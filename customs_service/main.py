from sqlalchemy.orm import Session
from fastapi import FastAPI, HTTPException, status, Depends,Header, File, UploadFile
from pydantic import BaseModel, Field
from typing import List, Optional
from database import db as mongo_db, customs_collection, remove_legacy_default_tariffs, calculate_customs_charges, get_db, engine, assessments_collection, permits_collection, finance_invoices_collection, finance_payments_collection, deposits_collection, port_charges_collection, customs_invoices_collection, customs_payments_collection # استيراد مجموعة MongoDB الخاصة بالجمارك
from bson import ObjectId
from bson.errors import InvalidId
from models import AssessmentUpdateModel, ExitPermit, Declaration
import os
import httpx
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
from tariff_reference import TARIFF_GROUPS, TARIFF_REFERENCE_YEAR, TARIFF_SOURCE
import jwt  
import requests
import uuid
import models
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
import mimetypes
import gridfs
from pathlib import Path

MAX_UPLOAD_BYTES = 10 * 1024 * 1024
finance_files = gridfs.GridFS(mongo_db, collection="finance_files")
permit_files = gridfs.GridFS(mongo_db, collection="permit_files")

def stored_file_response(store, name: str, missing: str):
    item = store.find_one({"filename": name})
    if item is None: raise HTTPException(404, missing)
    return Response(item.read(), media_type=mimetypes.guess_type(name)[0] or "application/octet-stream")

app = FastAPI(title="Port Customs Service")
@app.on_event("startup")
def on_startup():
  remove_legacy_default_tariffs()
  models.Base.metadata.create_all(bind=engine)
  # Customs records are shipment-scoped, not manifest-scoped. Remove the old
  # unique manifest index because one manifest may contain many shipments.
  try:
    customs_collection.drop_index("manifest_id_1")
  except Exception:
    pass
  try:
    customs_collection.create_index("cargo_id", name="customs_cargo_id_idx")
  except Exception as exc:
    print(f"Customs shipment lookup index not applied: {exc}")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173", "http://localhost:5174", "http://127.0.0.1:5174"],
    allow_origin_regex=r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# نموذج البيانات (Pydantic Model) للرسوم والإجراءات الجمركية
class CustomsModel(BaseModel):
    # حقول إجبارية أساسية
    cargo_id: str = Field(...,min_length=3)
    manifest_id: Optional[str] = None
    tracking_number: str
    declaration_number: str
    
    # حقول اختيارية بقيم افتراضية
    item_description: Optional[str] = None
    declared_value: Optional[float] = 0.0
    duty_tax: Optional[float] = 0.0
    fees_amount: Optional[float] = 0.0
    assessment_status: Optional[str] = "Pending"  # القيمة الافتراضية عند الإنشاء
    status: Optional[str] = "Active"
    
# دالة مساعدة لتحويل كائن MongoDB ObjectId إلى نص (String)
def customs_helper(customs) -> dict:
  return {
      "id": str(customs["_id"]),
      "manifest_id": customs.get("manifest_id"),
      "cargo_id": customs.get("cargo_id"),
      "shipment_number": customs.get("shipment_number") or customs.get("cargo_id"),
      "tracking_number": customs.get("tracking_number"),
      "declaration_number": customs.get("declaration_number"),
      "item_description": customs.get("item_description"),
      "declared_value": customs.get("declared_value"),
      "duty_tax": customs.get("duty_tax", 0.0),
      "fees_amount": customs.get("fees_amount", 0.0),
      "assessment_status": customs.get("assessment_status", "Pending"),
      "status": customs.get("status"),
      "currency": customs.get("currency"),
  }
def shipment_identifier_set(shipment: dict | None, requested_number: str) -> set[str]:
    """Return only identifiers belonging to this exact shipment (never its manifest)."""
    values = {str(requested_number).strip()}
    if shipment:
        for key in ("shipment_number", "id", "_id", "shipment_id", "cargo_id"):
            value = shipment.get(key)
            if value is not None and str(value).strip():
                values.add(str(value).strip())
    return values


def find_passed_inspection(records: list[dict], shipment: dict | None, shipment_number: str, manifest_id: str | None = None):
    identifiers = shipment_identifier_set(shipment, shipment_number)
    return next((x for x in records
                 if ({str(x.get(k) or "").strip() for k in ("shipment_number", "cargo_id", "shipment_id")} - {""}) & identifiers
                 and x.get("status") == "Passed"
                 and str(x.get("certificate_number") or "").strip()
                 and (not manifest_id or str(x.get("manifest_id") or "").strip() == str(manifest_id).strip())), None)


def require_passed_inspection(shipment_number: str, manifest_id: str | None = None):
    """Require a successful, certified inspection for this exact shipment."""
    try:
        shipments_response = requests.get(f"{MANIFEST_SERVICE_URL}/shipments/", timeout=5)
        shipments_response.raise_for_status()
        shipment = next((x for x in shipments_response.json() if str(x.get("shipment_number") or x.get("id")) == str(shipment_number)), None)
        response = requests.get(f"{INSPECTION_SERVICE_URL}/inspections/", timeout=5)
        response.raise_for_status()
        records = response.json()
    except requests.RequestException as exc:
        raise HTTPException(status_code=503, detail="تعذر التحقق من شهادة المعاينة حالياً؛ حاولي مرة أخرى") from exc
    inspection = find_passed_inspection(records, shipment, shipment_number, manifest_id)
    if not inspection:
        raise HTTPException(status_code=409, detail="يجب إكمال تفتيش الشحنة واعتماد نتيجة المعاينة وإصدار شهادة المعاينة أولاً")
    return inspection

# Specific collection routes must be registered before the single-segment item route below.
def mongo_clean(doc):
  if not doc:
    return doc
  result = dict(doc)
  result["id"] = str(result.pop("_id"))
  return result

@app.get("/customs/by-manifest/{manifest_id}")
def get_customs_by_manifest(manifest_id: str):
  record = customs_collection.find_one({"manifest_id": manifest_id})
  if not record:
    raise HTTPException(status_code=404, detail="Customs record not found for manifest")
  return customs_helper(record)

@app.get("/customs/assessments")
def list_frontend_assessments():
  return [mongo_clean(x) for x in assessments_collection.find().sort("created_at", -1)]

@app.get("/customs/permits")
def list_frontend_permits():
  return [mongo_clean(x) for x in permits_collection.find().sort("created_at", -1)]

@app.get("/customs/exit-permits")
def list_frontend_exit_permits(db: Session = Depends(get_db)):
  rows = db.query(ExitPermit).all()
  return [{"id": row.id, "shipment_number": row.declaration.shipment_ref if row.declaration else "", "manifest_id": "", "declaration_id": row.declaration_id, "permit_number": row.permit_number, "status": row.status, "issued_by": row.issued_by, "issued_at": row.issued_at.isoformat() if row.issued_at else None} for row in rows]

# server exception & البحث عن سجل عن طريق ID

@app.get("/customs/{item_id}")
def get_customs_item(item_id: str):
  try:
    obj_id = ObjectId(item_id)
    item = customs_collection.find_one({"_id": obj_id})
    if not item:
      raise HTTPException(
          status_code=status.HTTP_404_NOT_FOUND,
          detail="Customs record not found",
      )
    item["_id"] = str(item["_id"])
    return item
  except InvalidId:
    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail="Invalid ID format",
    )
  except HTTPException:
    raise
  except Exception:
    raise HTTPException(
        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
        detail="Database operation failed",
    )

class FinanceRecord(BaseModel):
    shipment_number: str = Field(..., min_length=1)
    manifest_id: Optional[str] = None
    source_department: str = "إدارة الميناء"
    description: str = ""
    amount: float = Field(..., gt=0)
    currency: str = "SDG"
    quantity: Optional[float] = None
    days: Optional[int] = None
    rate_sar: Optional[float] = None
    exchange_rate: Optional[float] = None
    teu_factor: Optional[float] = None
    unit: Optional[str] = None
    amount_sar: Optional[float] = None

class PortChargeLine(BaseModel):
    description: str
    quantity: float = Field(..., gt=0)
    days: int = Field(1, ge=1)
    rate_sdg: Optional[float] = None
    teu_factor: Optional[float] = 1

class PortChargesBatchCreate(BaseModel):
    shipment_number: str = Field(..., min_length=1)
    manifest_id: Optional[str] = None
    lines: List[PortChargeLine] = Field(..., min_length=1)

class FinanceInvoiceCreate(BaseModel):
    shipment_number: str
    manifest_id: Optional[str] = None
    currency: str = "SDG"

class FinancePaymentCreate(BaseModel):
    invoice_number: str
    method: str
    amount: float = Field(..., gt=0)
    reference_number: Optional[str] = None
    attachment_url: Optional[str] = None
    notes: Optional[str] = None

class DepositRequest(BaseModel):
    shipment_number: str
    manifest_id: Optional[str] = None
    reason: str = Field(..., min_length=3)
    amount: float = Field(..., gt=0)
    currency: str = "SDG"

class DepositSettlement(BaseModel):
    action: str
    amount: float = Field(..., gt=0)
    reason: str = Field(..., min_length=3)
    approval_reference: Optional[str] = None


def finance_clean(doc):
    if not doc: return None
    row = dict(doc); row["id"] = str(row.pop("_id"))
    for key in ("created_at", "paid_at", "settled_at"):
        if row.get(key) and hasattr(row[key], "isoformat"): row[key] = row[key].isoformat()
    return row

FINANCE_JWT_SECRET = os.getenv("JWT_SECRET", "super-secret-port-key-2026")

def finance_user(authorization: str | None = Header(default=None)):
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Authentication required")
    try:
        claims = jwt.decode(authorization.split(" ",1)[1].strip(), FINANCE_JWT_SECRET, algorithms=["HS256"])
    except jwt.PyJWTError:
        raise HTTPException(status_code=401, detail="Invalid or expired token")
    username = claims.get("sub"); role = str(claims.get("role", "")).lower()
    if not username or not role: raise HTTPException(status_code=401, detail="Invalid user claims")
    return {"username":username,"role":role}

def finance_roles(*allowed_roles):
    def dependency(user=Depends(finance_user)):
        if user["role"] not in {r.lower() for r in allowed_roles}:
            raise HTTPException(status_code=403, detail="Finance role is not authorized")
        return user
    return dependency

@app.get("/finance/charges")
def list_finance_charges(user=Depends(finance_roles("Admin", "Accountant", "Port"))):
    return [finance_clean(x) for x in port_charges_collection.find().sort("created_at", -1)]

@app.post("/finance/charges", status_code=201)
def create_finance_charge(payload: FinanceRecord, authorization: str | None = Header(default=None), user=Depends(finance_roles("Admin", "Port"))):
    try:
        response = requests.get(f"{MANIFEST_SERVICE_URL}/shipments/", timeout=5); response.raise_for_status()
        shipment = next((x for x in response.json() if str(x.get("shipment_number") or x.get("id")) == payload.shipment_number), None)
    except requests.RequestException as exc:
        raise HTTPException(503, "تعذر التحقق من عملة الشحنة") from exc
    if not shipment: raise HTTPException(404, "الشحنة غير موجودة")
    if not shipment.get("final_release_number"):
        raise HTTPException(409, "لا يمكن احتساب رسوم الميناء قبل وصول الإفراج الجمركي النهائي")
    if finance_invoices_collection.find_one({"shipment_number":payload.shipment_number,"source_department":"إدارة الميناء","status":{"$in":["Issued","PartiallyPaid","Paid"]}}):
        raise HTTPException(409, "صدرت فاتورة الميناء بالفعل؛ لا يمكن إضافة رسوم جديدة بعد إصدارها")
    # Port service invoices are issued directly in SDG; no foreign-exchange calculation.
    currency = "SDG"
    row = payload.model_dump(); row["currency"] = currency
    row.update({"status":"Recorded", "created_by":user["username"], "created_at":datetime.now(timezone.utc)})
    result = port_charges_collection.insert_one(row)
    try:
        fee_response = requests.patch(f"{MANIFEST_SERVICE_URL}/shipments/{payload.shipment_number}/fees",json={"amount":payload.amount,"currency":currency,"description":payload.description},headers={"Authorization":authorization or ""},timeout=5)
        fee_response.raise_for_status()
    except requests.RequestException as exc:
        port_charges_collection.delete_one({"_id":result.inserted_id})
        raise HTTPException(503, "تعذر تحديث إجمالي رسوم الشحنة في سجل الميناء؛ لم يتم حفظ الرسم") from exc
    return {"message":"تم تسجيل رسم الميناء وتحديث إجمالي رسوم الشحنة", "data":finance_clean(port_charges_collection.find_one({"_id":result.inserted_id}))}

PORT_TARIFF_VERSION = "SDG-EST-2026-01"
PORT_TARIFF = {
    "مناولة الحاويات": {"rate": 250000, "unit": "حاوية 20 قدم", "daily": False},
    "الخدمات البحرية - قدوم ومغادرة": {"rate": 1000000, "unit": "عملية", "daily": False},
    "استخدام الرصيف": {"rate": 50000, "unit": "يوم", "daily": True},
    "البضائع العامة": {"rate": 18000, "unit": "طن", "daily": False},
    "المركبات": {"rate": 140000, "unit": "مركبة", "daily": False},
    "المواشي": {"rate": 5000, "unit": "رأس", "daily": False},
    "الأرضيات والتخزين": {"rate": 35000, "unit": "حاوية 20 قدم/يوم", "daily": True},
    "إعادة مناولة الحاوية": {"rate": 100000, "unit": "عملية/حاوية", "daily": False},
    "نقل الحاوية داخل الميناء": {"rate": 75000, "unit": "حاوية", "daily": False},
    "تحميل البضائع العامة": {"rate": 15000, "unit": "طن", "daily": False},
    "تفريغ البضائع العامة": {"rate": 18000, "unit": "طن", "daily": False},
    "تخزين البضائع العامة": {"rate": 2500, "unit": "طن/يوم", "daily": True},
    "خدمات ساحة إضافية": {"rate": 10000, "unit": "حاوية/يوم", "daily": True},
}

@app.get("/finance/tariff")
def get_port_tariff(user=Depends(finance_roles("Admin", "Accountant", "Port"))):
    return {"version": PORT_TARIFF_VERSION, "currency": "SDG", "estimated": True, "free_storage_days": 10, "items": PORT_TARIFF}

@app.post("/finance/charges/batch", status_code=201)
def create_finance_charges_batch(payload: PortChargesBatchCreate, authorization: str | None = Header(default=None), user=Depends(finance_roles("Admin", "Port"))):
    """Calculate port services directly in SDG using the server tariff; no FX conversion."""
    try:
        response = requests.get(f"{MANIFEST_SERVICE_URL}/shipments/", timeout=5); response.raise_for_status()
        shipment = next((x for x in response.json() if str(x.get("shipment_number") or x.get("id")) == payload.shipment_number), None)
    except requests.RequestException as exc:
        raise HTTPException(503, "تعذر التحقق من بيانات الشحنة") from exc
    if not shipment: raise HTTPException(404, "الشحنة غير موجودة")
    if not shipment.get("final_release_number"):
        raise HTTPException(409, "لا يمكن تسجيل رسوم الميناء قبل الإفراج الجمركي النهائي")
    if finance_invoices_collection.find_one({"shipment_number":payload.shipment_number,"source_department":"إدارة الميناء","status":{"$in":["Issued","PartiallyPaid","Paid"]}}):
        raise HTTPException(409, "صدرت فاتورة الميناء بالفعل؛ لا يمكن إضافة رسوم جديدة")
    created=[]; total=0.0
    for line in payload.lines:
        tariff = PORT_TARIFF.get(line.description)
        if not tariff: raise HTTPException(422, f"بند خدمة غير معتمد: {line.description}")
        factor = float(line.teu_factor or 1) if line.description == "مناولة الحاويات" else 1.0
        if line.description == "مناولة الحاويات" and factor not in (1.0, 1.6, 1.8):
            raise HTTPException(422, "اختاري معامل الحاوية 20 قدماً أو 40 قدماً المعتمد")
        billable_days = line.days
        if line.description == "الأرضيات والتخزين":
            billable_days = max(0, line.days - 10)
        units = line.quantity * factor
        amount_sdg = round(float(tariff["rate"]) * units * (billable_days if tariff["daily"] else 1), 2)
        row={"shipment_number":payload.shipment_number,"manifest_id":str(shipment.get("manifest_id") or payload.manifest_id or ""),"source_department":"إدارة الميناء","description":line.description,"amount":amount_sdg,"currency":"SDG","quantity":line.quantity,"days":line.days,"billable_days":billable_days,"rate_sdg":float(tariff["rate"]),"tariff_version":PORT_TARIFF_VERSION,"tariff_estimated":True,"teu_factor":factor,"unit":tariff["unit"],"status":"Recorded","created_by":user["username"],"created_at":datetime.now(timezone.utc)}
        result=port_charges_collection.insert_one(row)
        try:
            fee_response=requests.patch(f"{MANIFEST_SERVICE_URL}/shipments/{payload.shipment_number}/fees",json={"amount":amount_sdg,"currency":"SDG","description":line.description},headers={"Authorization":authorization or ""},timeout=5); fee_response.raise_for_status()
        except requests.RequestException as exc:
            port_charges_collection.delete_one({"_id":result.inserted_id})
            raise HTTPException(503,"تعذر تحديث إجمالي رسوم الشحنة؛ أوقفت العملية عند هذا البند") from exc
        created.append(finance_clean(port_charges_collection.find_one({"_id":result.inserted_id}))); total += amount_sdg
    return {"message":"تم حساب وتسجيل الخدمات بالتعرفة التقديرية المباشرة بالجنيه السوداني دون تحويل عملة","currency":"SDG","tariff_version":PORT_TARIFF_VERSION,"total_amount":round(total,2),"data":created}

@app.get("/finance/invoices")
def list_finance_invoices(user=Depends(finance_roles("Admin", "Accountant", "Port"))):
    # Keep legacy combined invoices in storage, but do not present them as new port invoices.
    query = {"source_department":"إدارة الميناء", "customs_amount":0}
    return [finance_clean(x) for x in finance_invoices_collection.find(query).sort("created_at", -1)]

@app.post("/finance/invoices", status_code=201)
def create_finance_invoice(payload: FinanceInvoiceCreate, user=Depends(finance_roles("Admin", "Port"))):
    """Issue a port-only invoice after customs final release; Accountant only receives and collects it."""
    try:
        shipment_response = requests.get(f"{MANIFEST_SERVICE_URL}/shipments/", timeout=5)
        shipment_response.raise_for_status()
        shipment = next((x for x in shipment_response.json() if str(x.get("shipment_number") or x.get("id")) == payload.shipment_number), None)
    except requests.RequestException as exc:
        raise HTTPException(503, "تعذر التحقق من بيانات الشحنة") from exc
    if not shipment:
        raise HTTPException(404, "الشحنة غير موجودة")
    if not shipment.get("final_release_number"):
        raise HTTPException(409, "لا يمكن إصدار فاتورة الميناء قبل الإفراج الجمركي النهائي")
    invoice_currency = "SDG"
    existing = finance_invoices_collection.find_one({"shipment_number":payload.shipment_number, "source_department":"إدارة الميناء", "status":{"$in":["Issued","PartiallyPaid","Paid"]}})
    if existing:
        raise HTTPException(status_code=409, detail="توجد فاتورة مينائية فعالة لهذه الشحنة")
    charges = list(port_charges_collection.find({"shipment_number": payload.shipment_number}))
    if not charges:
        raise HTTPException(status_code=400, detail="لم تسجل رسوم ميناء لهذه الشحنة")
    if any(str(x.get("currency") or "SDG").upper() != "SDG" for x in charges):
        raise HTTPException(status_code=409, detail="توجد رسوم بعملة مختلفة عن عملة الشحنة")
    port_amount = round(sum(float(x.get("amount", 0) or 0) for x in charges), 2)
    if port_amount <= 0:
        raise HTTPException(status_code=422, detail="لا يمكن إصدار فاتورة بقيمة صفر")
    number = f"P-INV-{datetime.now(timezone.utc).year}-{uuid.uuid4().hex[:8].upper()}"
    port_lines = [{"charge_id":str(x.get("_id")),"description":x.get("description"),"amount":float(x.get("amount",0) or 0),"currency":invoice_currency,"created_at":x.get("created_at")} for x in charges]
    row = payload.model_dump(); row.update({"manifest_id":str(shipment.get("manifest_id") or payload.manifest_id or ""),"currency":invoice_currency,"source_department":"إدارة الميناء","customs_amount":0,"port_amount":port_amount,"customs_lines":[],"port_charge_lines":port_lines,"invoice_number":number,"total_amount":port_amount,"paid_amount":0,"balance":port_amount,"status":"Issued","issued_by":user["username"],"created_at":datetime.now(timezone.utc)})
    result = finance_invoices_collection.insert_one(row)
    return {"message":"تم إصدار فاتورة الميناء وإرسالها إلى الحسابات", "data":finance_clean(finance_invoices_collection.find_one({"_id":result.inserted_id}))}

@app.get("/finance-uploads/{filename}")
def get_finance_payment_attachment(filename: str, user=Depends(finance_roles("Admin", "Accountant"))):
    safe_name = Path(filename).name
    return stored_file_response(finance_files, safe_name, "مرفق الدفع غير موجود")

@app.post("/finance/payments/attachment", status_code=201)
async def upload_finance_payment_attachment(file: UploadFile = File(...), user=Depends(finance_roles("Admin", "Accountant"))):
    ext = Path(file.filename or "").suffix.lower()
    if ext not in {".jpg", ".jpeg", ".png", ".webp", ".pdf"}:
        raise HTTPException(status_code=400, detail="نوع الملف غير مدعوم")
    stored = f"{uuid.uuid4().hex}{ext}"
    content = await file.read()
    if not content or len(content) > MAX_UPLOAD_BYTES: raise HTTPException(413, "الملف فارغ أو يتجاوز 10 ميجابايت")
    finance_files.put(content, filename=stored)
    return {"attachment_url": f"/finance-uploads/{stored}", "filename": file.filename}

def confirm_port_fees_paid(invoice: dict) -> bool:
    shipment_number = str(invoice.get("shipment_number") or "")
    if not shipment_number: return False
    try:
        response = requests.patch(
            f"{MANIFEST_SERVICE_URL}/shipments/{shipment_number}/fees/confirm-payment",
            headers={"X-Service-Key": os.getenv("INTERNAL_SERVICE_TOKEN", "super-secret-internal-key-123")},
            timeout=5,
        )
        response.raise_for_status()
        try:
            requests.post(
                f"{os.getenv('NOTIFICATION_SERVICE_URL', 'http://notification_service:8004')}/notifications/internal/department",
                json={"department":"إدارة الميناء", "shipment_number":shipment_number, "manifest_id":invoice.get("manifest_id"),
                      "subject":"اكتمال سداد فاتورة الشحنة", "message":f"تم تأكيد سداد فاتورة الميناء للشحنة {shipment_number}. يمكن لإدارة الميناء استكمال التحقق من شروط إذن الخروج."},
                headers={"X-Service-Key": os.getenv("INTERNAL_SERVICE_TOKEN", "super-secret-internal-key-123")}, timeout=5
            ).raise_for_status()
        except requests.RequestException as notify_exc:
            print(f"Port payment notification failed for {shipment_number}: {notify_exc}")
        return True
    except requests.RequestException as exc:
        print(f"Could not sync paid port fees for {shipment_number}: {exc}")
        return False

@app.post("/finance/payments", status_code=201)
def create_finance_payment(payload: FinancePaymentCreate, user=Depends(finance_roles("Admin", "Accountant"))):
    if payload.method not in {"Cash", "Electronic"}: raise HTTPException(status_code=422, detail="طريقة الدفع غير مدعومة")
    if payload.method == "Electronic" and not payload.attachment_url: raise HTTPException(status_code=422, detail="يجب إرفاق إشعار التحويل الإلكتروني")
    invoice = finance_invoices_collection.find_one({"invoice_number":payload.invoice_number})
    if not invoice: raise HTTPException(status_code=404, detail="رقم الفاتورة غير موجود")
    if invoice.get("source_department") != "إدارة الميناء" or float(invoice.get("customs_amount", 0) or 0) > 0:
        raise HTTPException(status_code=409, detail="الحسابات المركزية تستقبل فواتير الميناء فقط؛ الرسوم الجمركية تُحصّل داخل الحسابات الجمركية")
    oid = invoice["_id"]
    if payload.amount > float(invoice.get("balance",0)): raise HTTPException(status_code=422, detail="المبلغ أكبر من الرصيد المتبقي")
    # electronic evidence is recorded as pending until reconciled by an authorized accountant
    state = "PendingVerification" if payload.method == "Electronic" else "Confirmed"
    now = datetime.now(timezone.utc)
    row = payload.model_dump(); row.update({"invoice_id":str(oid),"invoice_number":payload.invoice_number,"shipment_number":invoice.get("shipment_number"),"currency":invoice.get("currency"),"status":state,"recorded_by":user["username"],"created_at":now,"receipt_number":f"PR-{now:%Y%m%d}-{uuid.uuid4().hex[:6].upper()}"})
    result = finance_payments_collection.insert_one(row)
    if state == "Confirmed":
        new_paid = round(float(invoice.get("paid_amount",0))+payload.amount,2); balance=round(float(invoice["total_amount"])-new_paid,2)
        finance_invoices_collection.update_one({"_id":oid},{"$set":{"paid_amount":new_paid,"balance":balance,"status":"Paid" if balance == 0 else "PartiallyPaid"}})
        if balance == 0: confirm_port_fees_paid({**invoice, "shipment_number": invoice.get("shipment_number")})
    return {"message":"تم تسجيل عملية الدفع", "data":finance_clean(finance_payments_collection.find_one({"_id":result.inserted_id}))}

@app.get("/finance/payments")
def list_finance_payments(user=Depends(finance_roles("Admin", "Accountant"))):
    return [finance_clean(x) for x in finance_payments_collection.find().sort("created_at", -1)]

@app.patch("/finance/payments/{payment_id}/verify")
def verify_finance_payment(payment_id: str, user=Depends(finance_roles("Admin", "Accountant"))):
    try: poid = ObjectId(payment_id)
    except InvalidId: raise HTTPException(status_code=400, detail="معرّف الدفع غير صحيح")
    payment = finance_payments_collection.find_one({"_id":poid})
    if not payment: raise HTTPException(status_code=404, detail="عملية الدفع غير موجودة")
    if payment.get("status") != "PendingVerification": raise HTTPException(status_code=409, detail="عملية الدفع ليست بانتظار التحقق")
    try: ioid = ObjectId(payment["invoice_id"])
    except InvalidId: raise HTTPException(status_code=400, detail="معرّف الفاتورة المرتبطة غير صحيح")
    invoice = finance_invoices_collection.find_one({"_id":ioid})
    if not invoice: raise HTTPException(status_code=404, detail="الفاتورة المرتبطة غير موجودة")
    if float(payment["amount"]) > float(invoice.get("balance",0)): raise HTTPException(status_code=409, detail="المبلغ يتجاوز رصيد الفاتورة الحالي")
    finance_payments_collection.update_one({"_id":poid},{"$set":{"status":"Confirmed","verified_by":user["username"],"verified_at":datetime.now(timezone.utc)}})
    paid=round(float(invoice.get("paid_amount",0))+float(payment["amount"]),2); balance=round(float(invoice["total_amount"])-paid,2)
    finance_invoices_collection.update_one({"_id":ioid},{"$set":{"paid_amount":paid,"balance":balance,"status":"Paid" if balance == 0 else "PartiallyPaid"}})
    if balance == 0: confirm_port_fees_paid(invoice)
    return {"message":"تم التحقق من الدفع وتحديث رصيد الفاتورة", "payment":finance_clean(finance_payments_collection.find_one({"_id":poid})), "invoice":finance_clean(finance_invoices_collection.find_one({"_id":ioid}))}

@app.get("/finance/deposits")
def list_deposits(user=Depends(finance_roles("Admin", "Accountant"))):
    return [finance_clean(x) for x in deposits_collection.find().sort("created_at", -1)]

@app.post("/finance/deposits/request", status_code=201)
def request_deposit(payload: DepositRequest, user=Depends(finance_roles("Admin", "Port"))):
    row = payload.model_dump(); row.update({"status":"Requested","requested_by":user["username"],"created_at":datetime.now(timezone.utc),"received_amount":0,"balance":payload.amount,"transactions":[]})
    result = deposits_collection.insert_one(row)
    return {"message":"تم إنشاء طلب الأمانة", "data":finance_clean(deposits_collection.find_one({"_id":result.inserted_id}))}

@app.patch("/finance/deposits/{deposit_id}/receive")
def receive_deposit(deposit_id: str, amount: float, user=Depends(finance_roles("Admin", "Accountant"))):
    try: oid=ObjectId(deposit_id)
    except InvalidId: raise HTTPException(status_code=400, detail="معرّف الأمانة غير صحيح")
    dep=deposits_collection.find_one({"_id":oid})
    if not dep: raise HTTPException(status_code=404, detail="طلب الأمانة غير موجود")
    if amount <= 0 or amount > float(dep["balance"]): raise HTTPException(status_code=422, detail="قيمة الاستلام غير صحيحة")
    received=round(float(dep.get("received_amount",0))+amount,2); balance=round(float(dep["amount"])-received,2)
    receipt_number = dep.get("receipt_number") or f"DEP-{datetime.now(timezone.utc).year}-{uuid.uuid4().hex[:8].upper()}"
    deposits_collection.update_one({"_id":oid},{"$set":{"receipt_number":receipt_number,"received_amount":received,"balance":balance,"status":"Received" if balance==0 else "PartiallyReceived"},"$push":{"transactions":{"type":"Receive","amount":amount,"by":user["username"],"at":datetime.now(timezone.utc)}}})
    return finance_clean(deposits_collection.find_one({"_id":oid}))

@app.patch("/finance/deposits/{deposit_id}/settlement")
def settle_deposit(deposit_id: str, payload: DepositSettlement, user=Depends(finance_roles("Admin", "Accountant"))):
    if payload.action not in {"Refund","Deduct"}: raise HTTPException(status_code=422, detail="نوع التسوية غير صحيح")
    try: oid=ObjectId(deposit_id)
    except InvalidId: raise HTTPException(status_code=400, detail="معرّف الأمانة غير صحيح")
    dep=deposits_collection.find_one({"_id":oid})
    if not dep: raise HTTPException(status_code=404, detail="الأمانة غير موجودة")
    if payload.amount > float(dep.get("balance",0)): raise HTTPException(status_code=422, detail="المبلغ يتجاوز رصيد الأمانة")
    if payload.action == "Deduct" and not payload.approval_reference:
        raise HTTPException(status_code=422, detail="رقم اعتماد الجهة المخولة مطلوب قبل الخصم من الأمانة")
    deposits_collection.update_one({"_id":oid},{"$inc":{"balance":-payload.amount},"$set":{"status":"Settled" if payload.amount==float(dep.get("balance",0)) else "PartiallySettled"},"$push":{"transactions":{"type":payload.action,"amount":payload.amount,"reason":payload.reason,"approval_reference":payload.approval_reference,"by":user["username"],"at":datetime.now(timezone.utc)}}})
    return finance_clean(deposits_collection.find_one({"_id":oid}))

@app.get("/")
def customs_root():
    return {"message": "Customs Service is running and connected to MongoDB (customs_db)"}


# 1. إضافة سجل جمركي أو رسوم جديدة

@app.post("/customs/", status_code=status.HTTP_201_CREATED)
def create_customs_record(customs: CustomsModel):
  customs_dict = customs.dict()
  customs_dict["manifest_id"] = customs_dict.get("manifest_id") or None
  customs_dict["shipment_number"] = customs_dict.get("shipment_number") or customs_dict.get("cargo_id")

  # This endpoint only synchronizes inspection metadata from the inspection outbox.
  # It must not perform a customs assessment or calculate payable charges.
  customs_dict["duty_tax"] = 0.0
  customs_dict["fees_amount"] = 0.0
  customs_dict["assessment_status"] = "Pending"
  customs_dict["status"] = "AwaitingCustomsAssessment" if customs_dict.get("status") == "Active" else customs_dict.get("status", "Active")

  # Upsert by the canonical shipment identifier. Never collapse several
  # shipments that share the same manifest into one customs record.
  customs_collection.update_one(
      {"cargo_id": customs_dict["cargo_id"]},
      {"$set": customs_dict, "$setOnInsert": {"created_at": datetime.now(timezone.utc)}},
      upsert=True,
  )
  created_record = customs_collection.find_one({"cargo_id": customs_dict["cargo_id"]})
  return {
      "message": "Customs record created or updated successfully",
      "data": customs_helper(created_record),
  }


# 2. استعراض جميع السجلات الجمركية
@app.get("/customs/", response_model=List[dict])
def get_all_customs_records():
    records = []
    for record in customs_collection.find():
        records.append(customs_helper(record))
    return records

# 3. التقييم الجمركي
@app.patch("/customs/{item_id}/assessment")
def update_assessment_status(item_id: str, payload: AssessmentUpdateModel):
  try:
    obj_id = ObjectId(item_id)

    existing_doc = customs_collection.find_one({"_id": obj_id})
    if not existing_doc:
      raise HTTPException(
          status_code=status.HTTP_404_NOT_FOUND,
          detail="Customs record not found",
      )

    if existing_doc.get("assessment_status") == "Approved":
      raise HTTPException(
          status_code=status.HTTP_400_BAD_REQUEST,
          detail="Cannot modify an already approved assessment",
      )
    if payload.assessment_status == "Approved":
      require_passed_inspection(str(existing_doc.get("cargo_id") or ""), str(existing_doc.get("manifest_id") or "") or None)

    update_fields = {"assessment_status": payload.assessment_status}
    if payload.reviewer_notes is not None:
      update_fields["reviewer_notes"] = payload.reviewer_notes

    customs_collection.update_one({"_id": obj_id}, {"$set": update_fields})

    updated_doc = customs_collection.find_one({"_id": obj_id})
    updated_doc["_id"] = str(updated_doc["_id"])
    return updated_doc
  except InvalidId:
    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail="Invalid ID format",
    )
  except HTTPException:
    raise
  except Exception:
    raise HTTPException(
        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
        detail="Failed to update assessment status",
    )

  # ربط خدمة الجمارك بخدمة التفيش 
@app.get("/customs/{item_id}/integration")
async def get_customs_integration(item_id: str):
  try:
    obj_id = ObjectId(item_id)
  except InvalidId:
    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail="Invalid customs record ID format",
    )

  record = customs_collection.find_one({"_id": obj_id})
  if not record:
    raise HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail="Customs record not found",
    )

  customs_data = customs_helper(record)
  cargo_id = customs_data.get("cargo_id")

  inspection_url = os.getenv(
      "INSPECTION_SERVICE_URL", "http://inspection_service:8001"
  )
  inspection_data = None

  if cargo_id:
    async with httpx.AsyncClient(timeout=5.0) as client:
      try:
        response = await client.get(f"{inspection_url}/inspections/{cargo_id}")
        if response.status_code == 200:
          inspection_data = response.json()
        else:
          inspection_data = {
              "status_code": response.status_code,
              "detail": response.text,
          }
      except httpx.RequestError as exc:
        inspection_data = {
            "status": "unavailable",
            "error": str(exc),
        }

  return {
      "message": "Customs integration data retrieved",
      "customs": customs_data,
      "inspection": inspection_data,
  }

REPORTS_SERVICE_URL = os.getenv("REPORTS_SERVICE_URL", "http://reports_service:8005")
INSPECTION_SERVICE_URL = os.getenv("INSPECTION_SERVICE_URL", "http://inspection_service:8001")
MANIFEST_SERVICE_URL = os.getenv("MANIFEST_SERVICE_URL", "http://manifest_service:8000")
INTERNAL_SERVICE_TOKEN = os.getenv("INTERNAL_SERVICE_TOKEN", "internal-port-secret")

JWT_SECRET_KEY = os.getenv("JWT_SECRET", "super-secret-port-key-2026")
JWT_ALGORITHM = os.getenv("JWT_ALGORITHM", "HS256")

def get_current_user(authorization: str | None = Header(default=None)):
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing or invalid Bearer token",
        )

    token = authorization.split(" ", 1)[1].strip()
    try:
        payload = jwt.decode(token, JWT_SECRET_KEY, algorithms=[JWT_ALGORITHM])
    except jwt.PyJWTError:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired token",
        )

    username = payload.get("sub") or payload.get("username")
    role = payload.get("role")

    if not username or not role:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Token missing required claims (username/role)",
        )
    return {
        "username": username,
        "role": role,
    }

def require_customs_or_admin(current_user=Depends(get_current_user)):
    if isinstance(current_user, dict):
        role = current_user.get("role")
    else:
        role = getattr(current_user, "role", None)

    if (role or "").lower() not in {"customsofficer", "admin"}:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only CustomsOfficer or Admin can issue exit permits",
        )
    return current_user


def require_port_or_admin(current_user=Depends(get_current_user)):
    role = str(current_user.get("role", "") if isinstance(current_user, dict) else getattr(current_user, "role", "")).lower()
    if role not in {"port", "admin"}:
        raise HTTPException(status_code=403, detail="Only Port or Admin can issue shipment exit permits")
    return current_user

def send_exit_permit_to_reports(permit_payload: dict, auth_header: str | None = None) -> bool:
    headers = {"X-Service-Key": INTERNAL_SERVICE_TOKEN}
    if auth_header:
        headers["Authorization"] = auth_header

    try:
        with httpx.Client(timeout=5.0) as client:
            resp = client.post(
                f"{REPORTS_SERVICE_URL}/reports/exit-permits",
                json=permit_payload,
                headers=headers,
            )
            return resp.status_code in (200, 201)
    except httpx.RequestError:
        return False

class ExitPermitResponse(BaseModel):
    id: int
    declaration_id: int
    permit_number: str
    status: str
    issued_by: str
    issued_at: datetime | None = None
    reports_synced: bool = False

class Config:
        from_attributes = True

class DeclarationCreate(BaseModel):
    shipment_ref: str
    goods_type: str
    port_type: str = "Sea"
    calculated_duty: float = 0.0
    status: str = "Cleared"


class DeclarationStatusUpdate(BaseModel):
    status: str

# اصدار اذن الخروج
@app.post(
    "/customs/declarations/{declaration_id}/exit-permit",
    response_model=ExitPermitResponse,
    status_code=status.HTTP_201_CREATED,
)
def create_exit_permit(
    declaration_id: int,
    authorization: str | None = Header(default=None),
    db: Session = Depends(get_db),
    current_user=Depends(require_customs_or_admin),
):
    declaration = db.query(Declaration).filter(Declaration.id == declaration_id).first()
    if not declaration:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Customs declaration not found",
        )

    if declaration.status != "Cleared":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Cannot issue exit permit when declaration status is '{declaration.status}'",
        )

    existing_permit = (
        db.query(ExitPermit)
        .filter(ExitPermit.declaration_id == declaration.id)
        .first()
    )
    if existing_permit:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Exit permit has already been issued for this declaration",
        )

    issued_at = datetime.now(timezone.utc)
    permit_number = f"EP-{issued_at.strftime('%Y%m%d')}-{declaration.id:05d}"
    username = current_user.get("username") if isinstance(current_user, dict) else getattr(current_user, "username", None) or "unknown"
    duty_val = float(getattr(declaration, "calculated_duty", None) or getattr(declaration, "duty_amount", 0.0) or 0.0)

    new_permit = ExitPermit(
        permit_number=permit_number,
        declaration_id=declaration.id,
        port_type=declaration.port_type,
        duty_amount=duty_val,
        status="Issued",
        issued_by=username,
        issued_at=issued_at,
    )

    db.add(new_permit)
    db.commit()
    db.refresh(new_permit)

    payload = {
        "manifest_id": declaration.shipment_ref,
        "permit_number": new_permit.permit_number,
        "declaration_id": new_permit.declaration_id,
        "port_type": new_permit.port_type,
        "duty_amount": new_permit.duty_amount,
        "status": new_permit.status,
        "issued_by": new_permit.issued_by,
        "issued_at": new_permit.issued_at.isoformat(),
    }


    reported_ok = send_exit_permit_to_reports(payload, auth_header=authorization)
    if reported_ok:
        new_permit.reports_synced = True
        db.commit()
        db.refresh(new_permit)

    return ExitPermitResponse(
        id=new_permit.id,
        permit_number=new_permit.permit_number,
        declaration_id=new_permit.declaration_id,
        port_type=new_permit.port_type,
        duty_amount=new_permit.duty_amount,
        status=new_permit.status,
        issued_by=new_permit.issued_by,
        reports_synced=new_permit.reports_synced,
        issued_at=new_permit.issued_at,
        reported_to_reports_service=reported_ok,
    )

# انشاء بيان جمركي في قاعدة البيانات
@app.post("/customs/declarations", status_code=201)
def create_declaration(
    payload: DeclarationCreate,
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_customs_or_admin),
):
    declaration = Declaration(
        shipment_ref=payload.shipment_ref,
        goods_type=payload.goods_type,
        port_type=payload.port_type,
        calculated_duty=payload.calculated_duty,
        status=payload.status,
    )
    db.add(declaration)
    db.commit()
    db.refresh(declaration)
    return {
        "id": declaration.id,
        "shipment_ref": declaration.shipment_ref,
        "goods_type": declaration.goods_type,
        "port_type": declaration.port_type,
        "calculated_duty": declaration.calculated_duty,
        "status": declaration.status,
    }

# تحديث حالة البيان الجمركي(status)
@app.patch("/customs/declarations/{declaration_id}/status")
def update_declaration_status(
    declaration_id: int,
    payload: DeclarationStatusUpdate,
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_customs_or_admin),
):
    declaration = db.query(Declaration).filter(Declaration.id == declaration_id).first()
    if not declaration:
        raise HTTPException(status_code=404, detail="Customs declaration not found")

    declaration.status = payload.status
    db.commit()
    db.refresh(declaration)
    return {
        "id": declaration.id,
        "status": declaration.status,
    }



# Frontend workflow APIs: assessments and goods permits are stored in MongoDB.
class FrontendAssessmentIn(BaseModel):
    manifest_id: str
    shipment_id: Optional[str] = None
    goods_description: str
    tariff_group: str
    goods_type: Optional[str] = None
    goods_category: Optional[str] = None
    goods_item: Optional[str] = None
    goods_specifications: Optional[str] = None
    hs_code: str = ""
    quantity: float = Field(gt=0)
    goods_value: float = Field(gt=0)
    currency: str = "USD"
    customs_value: float = Field(gt=0)
    duty_rate: float = Field(ge=0, le=100)
    valuation_mode: str = "declared"
    valuation_reason: Optional[str] = None

class FrontendPermitIn(BaseModel):
    shipment_id: str
    goods_description: str
    permit_type: str
    authority: str
    expiry_date: str
    status: str = "Pending"
    rejection_reason: Optional[str] = None

class FrontendPermitStatusIn(BaseModel):
    status: str
    rejection_reason: Optional[str] = None

class FrontendExitPermitIn(BaseModel):
    shipment_number: str


@app.post("/customs/assessments", status_code=201)
def create_frontend_assessment(payload: FrontendAssessmentIn, current_user=Depends(require_customs_or_admin)):
    if not payload.shipment_id:
        raise HTTPException(status_code=400, detail="اختاري شحنة مكتملة المعاينة قبل بدء التقييم الجمركي")
    try:
        shipment_response = requests.get(f"{MANIFEST_SERVICE_URL}/shipments/", timeout=5)
        shipment_response.raise_for_status()
        shipment = next((x for x in shipment_response.json() if str(x.get("shipment_number")) == payload.shipment_id and str(x.get("manifest_id")) == payload.manifest_id), None)
        if not shipment:
            raise HTTPException(status_code=404, detail="الشحنة غير مرتبطة بالمانيفست المحدد")
        manifest_response = requests.get(f"{MANIFEST_SERVICE_URL}/cargo/", timeout=5)
        manifest_response.raise_for_status()
        manifest = next((x for x in manifest_response.json() if str(x.get("tracking_number") or x.get("id")) == payload.manifest_id), None)
        if not manifest or manifest.get("status") not in {"Approved", "Cleared", "معتمد", "PartiallyReleased", "Released"}:
            raise HTTPException(status_code=409, detail="لا يمكن بدء التقييم قبل اعتماد المانيفست من إدارة الميناء")
        inspection_response = requests.get(f"{INSPECTION_SERVICE_URL}/inspections/", timeout=5)
        inspection_response.raise_for_status()
        inspected = any(str(x.get("cargo_id")) == payload.shipment_id and str(x.get("manifest_id")) == payload.manifest_id and x.get("status") == "Passed" and str(x.get("certificate_number") or "").strip() for x in inspection_response.json())
        if not inspected:
            raise HTTPException(status_code=400, detail="لا يمكن بدء الإجراءات الجمركية قبل اكتمال معاينة الشحنة بنجاح")
        active_permits = list(permits_collection.find({"shipment_id": payload.shipment_id, "status": {"$ne": "Rejected"}}))
        # No active permit record means this shipment has no permit requirement.
        # If a permit exists, every active permit must be approved.
        if any(x.get("status") != "Approved" for x in active_permits):
            raise HTTPException(status_code=409, detail="يجب استكمال التصاريح المطلوبة والحصول على الموافقات قبل التقييم الجمركي")
    except HTTPException:
        raise
    except requests.RequestException as exc:
        raise HTTPException(status_code=503, detail="تعذر التحقق من نتيجة المعاينة حالياً؛ حاولي مرة أخرى") from exc
    # Canonical goods data comes from the shipment record, not repeated browser entry.
    canonical_goods = {
        "goods_description": shipment.get("goods_description") or payload.goods_description,
        "goods_type": shipment.get("goods_type"),
        "goods_category": shipment.get("goods_category") or shipment.get("commodity"),
        "goods_item": shipment.get("goods_item"),
        "goods_specifications": shipment.get("goods_specifications"),
        "hs_code": shipment.get("hs_code") or "",
        "hs_code_status": shipment.get("hs_code_status") or "NeedsReview",
        "quantity": float(shipment.get("quantity") or payload.quantity),
        "goods_value": float(shipment.get("goods_value") or payload.goods_value),
        "currency": shipment.get("currency") or payload.currency,
    }
    tariff = TARIFF_GROUPS.get(payload.tariff_group)
    if not tariff:
        raise HTTPException(status_code=400, detail="اختاري فئة بضاعة صحيحة من جدول التعريفة التجريبي")
    # The backend is authoritative: do not trust a rate modified in the browser.
    applied_rate = float(tariff["rate"])
    if abs(float(payload.duty_rate) - applied_rate) > 0.0001:
        raise HTTPException(status_code=400, detail="نسبة الرسوم لا تطابق الفئة المختارة. أعيدي اختيار فئة البضاعة.")
    if payload.valuation_mode not in {"declared", "adjusted"}:
        raise HTTPException(status_code=422, detail="طريقة اعتماد القيمة غير صحيحة")
    if payload.valuation_mode == "adjusted" and not (payload.valuation_reason or "").strip():
        raise HTTPException(status_code=422, detail="سبب تعديل القيمة الجمركية مطلوب")
    if payload.valuation_mode == "declared" and abs(float(payload.customs_value) - float(canonical_goods["goods_value"])) > 0.01:
        raise HTTPException(status_code=422, detail="عند اعتماد القيمة المعلنة يجب أن تطابق القيمة المسجلة في الفاتورة")
    duty = round(payload.customs_value * applied_rate / 100, 2)
    doc = payload.model_dump()
    doc.update({"declared_value": float(canonical_goods["goods_value"]), "approved_customs_value": float(payload.customs_value),
        "valuation_mode": payload.valuation_mode, "valuation_reason": (payload.valuation_reason or "").strip() or None,
        "valuation_approved_by": str(current_user.get("sub") or current_user.get("username") or "unknown"),
        "valuation_approved_at": datetime.now(timezone.utc).isoformat()})
    doc.update(canonical_goods)
    doc.update({
        "duty_rate": applied_rate,
        "tariff_group_label": tariff["label"],
        "tariff_source": TARIFF_SOURCE,
        "tariff_reference_year": TARIFF_REFERENCE_YEAR,
        "tariff_status": "historical_experimental_not_official",
        "customs_duty": duty, "status": "Assessed",
        "assessment_date": datetime.now(timezone.utc).date().isoformat(),
        "created_at": datetime.now(timezone.utc)
    })
    inserted = assessments_collection.insert_one(doc)
    # One canonical customs record per manifest. Re-assessment updates the same record.
    customs_collection.update_one(
        {"cargo_id": payload.shipment_id},
        {"$set": {
            "cargo_id": payload.shipment_id,
            "shipment_number": payload.shipment_id,
            "manifest_id": payload.manifest_id,
            "tracking_number": payload.manifest_id,
            "item_description": payload.goods_description,
            "declared_value": payload.goods_value,
            "duty_tax": duty,
            "fees_amount": 0,
            "assessment_status": "Assessed",
            "status": "Active",
            "assessment_id": str(inserted.inserted_id),
            "updated_at": datetime.now(timezone.utc),
        }, "$setOnInsert": {"created_at": datetime.now(timezone.utc)}},
        upsert=True,
    )
    return {"message": "Assessment saved and customs record synchronized", "data": mongo_clean(assessments_collection.find_one({"_id": inserted.inserted_id})), "customs_record": customs_helper(customs_collection.find_one({"cargo_id": payload.shipment_id}))}

@app.post("/customs/permits", status_code=201)
def create_frontend_permit(payload: FrontendPermitIn, current_user=Depends(require_customs_or_admin)):
    try:
        response = requests.get(f"{MANIFEST_SERVICE_URL}/shipments/", timeout=5)
        response.raise_for_status()
        shipment = next((x for x in response.json() if str(x.get("shipment_number") or x.get("id")) == payload.shipment_id), None)
    except requests.RequestException as exc:
        raise HTTPException(503, "تعذر التحقق من الشحنة حالياً") from exc
    if not shipment:
        raise HTTPException(404, "الشحنة المحددة غير موجودة")
    manifest_id = str(shipment.get("manifest_id") or "")
    try:
        manifests_response = requests.get(f"{MANIFEST_SERVICE_URL}/cargo/", timeout=5)
        manifests_response.raise_for_status()
        manifest = next((x for x in manifests_response.json() if str(x.get("tracking_number") or x.get("id")) == manifest_id), None)
    except requests.RequestException as exc:
        raise HTTPException(503, "تعذر التحقق من اعتماد المانيفست") from exc
    if not manifest or manifest.get("status") not in {"Approved", "Cleared", "معتمد", "PartiallyReleased", "Released"}:
        raise HTTPException(409, "لا يمكن تسجيل تصريح قبل اعتماد المانيفست من إدارة الميناء")
    today = datetime.now(ZoneInfo("Africa/Khartoum")).date()
    try: expiry = datetime.strptime(payload.expiry_date, "%Y-%m-%d").date()
    except ValueError: raise HTTPException(422, "صيغة تاريخ انتهاء التصريح غير صحيحة")
    if expiry < today: raise HTTPException(422, "تاريخ انتهاء التصريح لا يمكن أن يسبق تاريخ رفعه")
    try:
        inspection_response = requests.get(f"{INSPECTION_SERVICE_URL}/inspections/", timeout=5); inspection_response.raise_for_status()
        inspected = any(str(x.get("cargo_id")) == payload.shipment_id and str(x.get("manifest_id")) == manifest_id and x.get("status") == "Passed" and str(x.get("certificate_number") or "").strip() for x in inspection_response.json())
    except requests.RequestException as exc:
        raise HTTPException(503, "تعذر التحقق من نتيجة المعاينة") from exc
    if not inspected: raise HTTPException(409, "لا تظهر الشحنة في سجل التصاريح إلا بعد اكتمال المعاينة بنتيجة سليمة")
    existing = permits_collection.find_one({"shipment_id": payload.shipment_id, "status": {"$in": ["Pending", "Approved"]}})
    if existing: raise HTTPException(409, "يوجد تصريح مسجل بالفعل لهذه الشحنة")
    count = permits_collection.count_documents({}) + 1
    year = datetime.now(timezone.utc).year
    doc = payload.model_dump(); doc["manifest_id"] = manifest_id
    doc["status"] = "Pending"
    doc["issue_date"] = today.isoformat()
    doc["attachments"] = []
    if doc.get("rejection_reason"): doc["rejection_reason"] = doc["rejection_reason"].strip()
    # Description is sourced from the shipment record, not re-entered by customs.
    doc["goods_description"] = shipment.get("goods_type") or shipment.get("goods_description") or doc.get("goods_description")
    doc.update({"permit_number": f"PER-{year}-{count:04d}", "issue_date": datetime.now(ZoneInfo("Africa/Khartoum")).date().isoformat(), "created_at": datetime.now(timezone.utc), "created_by": current_user.get("username", "unknown")})
    inserted = permits_collection.insert_one(doc)
    return {"message": "Permit saved", "data": mongo_clean(permits_collection.find_one({"_id": inserted.inserted_id}))}

@app.post("/customs/permits/{permit_id}/attachment", status_code=201)
async def upload_permit_attachment(permit_id: str, file: UploadFile = File(...), current_user=Depends(require_customs_or_admin)):
    try: oid = ObjectId(permit_id)
    except InvalidId: raise HTTPException(400, "Invalid permit ID")
    permit = permits_collection.find_one({"_id": oid})
    if not permit: raise HTTPException(404, "Permit not found")
    ext = Path(file.filename or "").suffix.lower()
    if ext not in {".pdf", ".png", ".jpg", ".jpeg", ".webp"}:
        raise HTTPException(415, "يسمح بملفات PDF والصور فقط")
    content = await file.read()
    if not content or len(content) > 10 * 1024 * 1024:
        raise HTTPException(413, "الملف فارغ أو يتجاوز 10 ميجابايت")
    safe_name = f"permit_{permit_id}_{uuid.uuid4().hex}{ext}"
    permit_files.put(content, filename=safe_name)
    metadata = {"filename": safe_name, "original_name": Path(file.filename or safe_name).name, "url": f"/customs/permits/files/{safe_name}", "uploaded_at": datetime.now(timezone.utc).isoformat(), "uploaded_by": current_user.get("username", "unknown")}
    permits_collection.update_one({"_id": oid}, {"$push": {"attachments": metadata}, "$set": {"updated_at": datetime.now(timezone.utc)}})
    return {"message": "تم رفع مستند التصريح", "attachment": metadata}

@app.get("/customs/permits/files/{filename}")
def get_permit_attachment(filename: str, current_user=Depends(require_customs_or_admin)):
    safe_name = Path(filename).name
    return stored_file_response(permit_files, safe_name, "مرفق التصريح غير موجود")

@app.patch("/customs/permits/{permit_id}/status")
def update_frontend_permit(permit_id: str, payload: FrontendPermitStatusIn, current_user=Depends(require_customs_or_admin)):
    if payload.status not in {"Pending", "Approved", "Rejected"}:
        raise HTTPException(400, "Invalid permit status")
    if payload.status == "Rejected" and not (payload.rejection_reason or "").strip():
        raise HTTPException(422, "سبب الرفض إلزامي")
    try:
        current = permits_collection.find_one({"_id": ObjectId(permit_id)})
    except InvalidId: raise HTTPException(400, "Invalid permit ID")
    if not current: raise HTTPException(404, "Permit not found")
    if payload.status == "Approved" and not current.get("attachments"):
        raise HTTPException(409, "لا يمكن الموافقة على التصريح قبل رفع مستند الجهة المختصة")
    try:
        result = permits_collection.update_one({"_id": ObjectId(permit_id)}, {"$set": {"status": payload.status, "rejection_reason": (payload.rejection_reason or "").strip() if payload.status == "Rejected" else None, "updated_at": datetime.now(timezone.utc), "status_updated_by": current_user.get("username", "unknown")}})
    except InvalidId:
        raise HTTPException(400, "Invalid permit ID")
    if not result.matched_count:
        raise HTTPException(404, "Permit not found")
    return mongo_clean(permits_collection.find_one({"_id": ObjectId(permit_id)}))


class CustomsPaymentIn(BaseModel):
    invoice_number: str
    method: str = "Cash"
    amount: float = Field(gt=0)
    reference_number: Optional[str] = None
    notes: Optional[str] = None

@app.get("/customs-finance/invoices")
def list_customs_finance_invoices(user=Depends(finance_roles("Admin", "CustomsOfficer"))):
    return [finance_clean(x) for x in customs_invoices_collection.find().sort("created_at", -1)]

@app.post("/customs-finance/invoices", status_code=201)
def issue_customs_finance_invoice(payload: FinanceInvoiceCreate, user=Depends(finance_roles("Admin", "CustomsOfficer"))):
    try:
        response = requests.get(f"{MANIFEST_SERVICE_URL}/shipments/", timeout=5); response.raise_for_status()
        shipment = next((x for x in response.json() if str(x.get("shipment_number") or x.get("id")) == payload.shipment_number), None)
    except requests.RequestException as exc:
        raise HTTPException(503, "تعذر التحقق من بيانات الشحنة") from exc
    if not shipment: raise HTTPException(404, "الشحنة غير موجودة")
    require_passed_inspection(payload.shipment_number, str(shipment.get("manifest_id") or "") or None)
    if shipment.get("final_release_number"):
        raise HTTPException(409, "صدر الإفراج النهائي لهذه الشحنة بالفعل")
    existing = customs_invoices_collection.find_one({"shipment_number":payload.shipment_number, "status":{"$in":["Issued","PartiallyPaid","Paid"]}})
    if existing: raise HTTPException(409, "توجد فاتورة جمركية فعالة لهذه الشحنة")
    # Match canonical and legacy shipment-key fields for existing records.
    shipment_keys = {"$or": [
        {"shipment_id": payload.shipment_number},
        {"shipment_number": payload.shipment_number},
        {"cargo_id": payload.shipment_number},
    ]}
    assessments = list(assessments_collection.find(shipment_keys))
    if not assessments: raise HTTPException(status_code=400, detail="لا يوجد تقييم جمركي مكتمل لهذه الشحنة")
    permits = list(permits_collection.find({"$and": [shipment_keys, {"status": {"$ne": "Rejected"}}]}))
    if not permits or any(x.get("status") not in {"Approved", "تمت الموافقة"} for x in permits):
        raise HTTPException(status_code=409, detail="يجب استكمال تصاريح الجهة المختصة والموافقة عليها قبل إصدار فاتورة الجمارك")
    currency = str(shipment.get("currency") or "SDG").upper()
    amount = round(sum(float(x.get("customs_duty", 0) or 0) for x in assessments), 2)
    if amount <= 0: raise HTTPException(422, "قيمة الرسوم الجمركية صفر؛ راجع التقييم قبل إصدار الفاتورة")
    number = f"C-INV-{datetime.now(timezone.utc).year}-{uuid.uuid4().hex[:8].upper()}"
    row = {"shipment_number":payload.shipment_number,"manifest_id":shipment.get("manifest_id"),"source_department":"شؤون الجمارك","currency":currency,"customs_amount":amount,"total_amount":amount,"paid_amount":0,"balance":amount,"status":"Issued","invoice_number":number,"assessment_ids":[str(x.get("_id")) for x in assessments],"issued_by":user["username"],"created_at":datetime.now(timezone.utc)}
    result = customs_invoices_collection.insert_one(row)
    return {"message":"تم إصدار فاتورة الرسوم الجمركية", "data":finance_clean(customs_invoices_collection.find_one({"_id":result.inserted_id}))}

@app.get("/customs-finance/payments")
def list_customs_finance_payments(user=Depends(finance_roles("Admin", "CustomsOfficer"))):
    return [finance_clean(x) for x in customs_payments_collection.find().sort("created_at", -1)]

@app.post("/customs-finance/payments", status_code=201)
def record_customs_finance_payment(payload: CustomsPaymentIn, user=Depends(finance_roles("Admin", "CustomsOfficer"))):
    if payload.method not in {"Cash", "Electronic"}: raise HTTPException(422, "طريقة الدفع غير مدعومة")
    if payload.method == "Electronic": raise HTTPException(422, "التحويل الإلكتروني يحتاج ربط مستند إثبات ومراجعة قبل اعتماد السداد؛ استخدم الدفع النقدي حالياً")
    invoice = customs_invoices_collection.find_one({"invoice_number":payload.invoice_number})
    if not invoice: raise HTTPException(404, "الفاتورة الجمركية غير موجودة")
    require_passed_inspection(str(invoice.get("shipment_number") or ""), str(invoice.get("manifest_id") or "") or None)
    if invoice.get("status") == "Paid" or float(invoice.get("balance", 0) or 0) <= 0:
        raise HTTPException(409, "الفاتورة الجمركية مسددة بالكامل بالفعل")
    if payload.amount > float(invoice.get("balance",0)): raise HTTPException(422, "المبلغ أكبر من الرصيد المتبقي")
    paid = round(float(invoice.get("paid_amount",0))+payload.amount,2)
    balance = round(float(invoice.get("total_amount",0))-paid,2)
    now = datetime.now(timezone.utc)
    row = {**payload.model_dump(),"invoice_id":str(invoice["_id"]),"shipment_number":invoice.get("shipment_number"),"currency":invoice.get("currency"),"status":"Confirmed","recorded_by":user["username"],"created_at":now,"receipt_number":f"CR-{now:%Y%m%d}-{uuid.uuid4().hex[:6].upper()}"}
    result = customs_payments_collection.insert_one(row)
    customs_invoices_collection.update_one({"_id":invoice["_id"]},{"$set":{"paid_amount":paid,"balance":balance,"status":"Paid" if balance == 0 else "PartiallyPaid","paid_at":now if balance == 0 else None}})
    return {"message":"تم تسجيل التحصيل وإصدار إيصال جمركي","data":finance_clean(customs_payments_collection.find_one({"_id":result.inserted_id})),"invoice":finance_clean(customs_invoices_collection.find_one({"_id":invoice["_id"]}))}

@app.post("/customs/shipments/{shipment_number}/final-release", status_code=201)
def issue_customs_final_release(shipment_number: str, authorization: str | None = Header(default=None), user=Depends(require_customs_or_admin)):
    invoice = customs_invoices_collection.find_one({"shipment_number":shipment_number,"status":"Paid","balance":0})
    if not invoice: raise HTTPException(409, "لا يمكن إصدار الإفراج النهائي قبل سداد الرسوم الجمركية بالكامل")
    try:
        response = requests.get(f"{MANIFEST_SERVICE_URL}/shipments/", timeout=5); response.raise_for_status()
        shipment = next((x for x in response.json() if str(x.get("shipment_number") or x.get("id")) == shipment_number), None)
        if not shipment: raise HTTPException(404, "الشحنة غير موجودة")
        if shipment.get("final_release_number"): return {"message":"الإفراج النهائي صادر مسبقاً","data":shipment,"already_issued":True}
        manifest_id = str(shipment.get("manifest_id") or "")
        manifests = requests.get(f"{MANIFEST_SERVICE_URL}/cargo/", timeout=5); manifests.raise_for_status()
        manifest = next((x for x in manifests.json() if str(x.get("tracking_number") or x.get("id")) == manifest_id), None)
        if not manifest or manifest.get("status") not in {"Approved","Cleared","معتمد","PartiallyReleased","Released"}: raise HTTPException(409, "المانيفست غير معتمد")
        inspection_response = requests.get(f"{INSPECTION_SERVICE_URL}/inspections/", timeout=5); inspection_response.raise_for_status()
        inspection = find_passed_inspection(inspection_response.json(), shipment, shipment_number, manifest_id)
        if not inspection: raise HTTPException(409, "المعاينة غير مكتملة أو لم تتم الموافقة عليها")
        if not assessments_collection.find_one({"shipment_id":shipment_number}): raise HTTPException(409, "لا يوجد تقييم جمركي مكتمل لهذه الشحنة")
        permits = list(permits_collection.find({"shipment_id":shipment_number, "status":{"$ne":"Rejected"}}))
        if any(x.get("status") != "Approved" for x in permits): raise HTTPException(409, "توجد تصاريح مطلوبة لم تحصل على الموافقة")
        internal = requests.post(f"{MANIFEST_SERVICE_URL}/shipments/{shipment_number}/customs-release", headers={"X-Service-Key":os.getenv("INTERNAL_SERVICE_TOKEN","super-secret-internal-key-123")}, json={"released_by":user.get("username","unknown")}, timeout=5)
        internal.raise_for_status()
        released = internal.json()
        try:
            requests.post(f"{os.getenv('NOTIFICATION_SERVICE_URL','http://notification_service:8004')}/notifications/internal/department",json={"department":"إدارة الميناء","shipment_number":shipment_number,"manifest_id":manifest_id,"subject":"إشعار إفراج جمركي نهائي","message":f"صدر الإفراج الجمركي النهائي للشحنة {shipment_number} برقم {released.get('final_release_number')}. يمكن بدء احتساب رسوم الميناء."},headers={"X-Service-Key":os.getenv("INTERNAL_SERVICE_TOKEN","super-secret-internal-key-123")},timeout=5).raise_for_status()
        except requests.RequestException as notify_exc: print(f"Port customs-release notification failed: {notify_exc}")
        return {"message":"تم إصدار الإفراج الجمركي النهائي وإشعار إدارة الميناء","data":released}
    except requests.RequestException as exc:
        raise HTTPException(503, f"تعذر إكمال إصدار الإفراج النهائي: {exc}") from exc

@app.post("/customs/exit-permits", status_code=201)
def create_frontend_exit_permit(payload: FrontendExitPermitIn, authorization: str | None = Header(default=None), db: Session = Depends(get_db), current_user=Depends(require_port_or_admin)):
    # The permit is issued per shipment, never per manifest.
    try:
        shipments_response = requests.get(f"{MANIFEST_SERVICE_URL}/shipments/", timeout=5)
        shipments_response.raise_for_status()
        shipment = next((x for x in shipments_response.json() if str(x.get("shipment_number") or x.get("id")) == payload.shipment_number), None)
        inspections_response = requests.get(f"{INSPECTION_SERVICE_URL}/inspections/", timeout=5)
        inspections_response.raise_for_status()
        inspection = find_passed_inspection(inspections_response.json(), shipment, payload.shipment_number, str(shipment.get("manifest_id") or "") if shipment else None)
    except requests.RequestException as exc:
        raise HTTPException(503, f"Could not verify workflow prerequisites: {exc}")
    if not shipment:
        raise HTTPException(404, "Shipment not found")
    if not shipment.get("final_release_number"):
        raise HTTPException(400, "يجب وصول الإفراج الجمركي النهائي قبل إصدار إذن الخروج")
    if not shipment.get("port_fees_paid"):
        raise HTTPException(400, "يجب تأكيد سداد رسوم الميناء قبل إصدار إذن الخروج")
    manifest_id = str(shipment.get("manifest_id") or "")
    if not manifest_id:
        raise HTTPException(400, "Shipment is not linked to a manifest")
    try:
        manifest_response = requests.get(f"{MANIFEST_SERVICE_URL}/cargo/", timeout=5)
        manifest_response.raise_for_status()
        manifest = next((x for x in manifest_response.json() if str(x.get("tracking_number")) == manifest_id), None)
    except requests.RequestException as exc:
        raise HTTPException(503, f"Could not verify manifest: {exc}")
    if not manifest or manifest.get("status") not in {"Approved", "Cleared", "PartiallyReleased", "Released"}:
        raise HTTPException(400, "Manifest must be approved before issuing a shipment exit permit")
    if not inspection:
        raise HTTPException(400, "A passed inspection with a certificate is required for this shipment")
    assessment = assessments_collection.find_one({"shipment_id": payload.shipment_number})
    if not assessment:
        raise HTTPException(400, "A customs assessment is required for this shipment")
    permit_docs = list(permits_collection.find({"shipment_id": payload.shipment_number, "status":{"$ne":"Rejected"}}))
    if any(x.get("status") != "Approved" for x in permit_docs):
        raise HTTPException(400, "كل التصاريح المطلوبة لهذه الشحنة يجب أن تكون معتمدة")
    declaration = db.query(Declaration).filter(Declaration.shipment_ref == payload.shipment_number).first()
    if not declaration:
        declaration = Declaration(shipment_ref=payload.shipment_number, goods_type=shipment.get("goods_description", "General Cargo"), port_type="Sea", calculated_duty=float(assessment.get("customs_duty", 0)), status="Cleared")
        db.add(declaration); db.commit(); db.refresh(declaration)
    if declaration.status != "Cleared":
        raise HTTPException(400, "Declaration must be cleared before issuing an exit permit")
    existing = db.query(ExitPermit).filter(ExitPermit.declaration_id == declaration.id).first()
    if existing:
        return {"id": existing.id, "shipment_number": payload.shipment_number, "manifest_id": manifest_id, "declaration_id": existing.declaration_id, "permit_number": existing.permit_number, "status": existing.status, "issued_by": existing.issued_by, "issued_at": existing.issued_at.isoformat() if existing.issued_at else None, "already_issued": True}
    now = datetime.now(timezone.utc)
    username = current_user.get("username", "unknown") if isinstance(current_user, dict) else getattr(current_user, "username", "unknown")
    permit = ExitPermit(permit_number=f"EP-{now:%Y%m%d}-{declaration.id:05d}", declaration_id=declaration.id, port_type=declaration.port_type, duty_amount=float(declaration.calculated_duty or 0), status="Issued", issued_by=username, issued_at=now)
    db.add(permit); db.commit(); db.refresh(permit)
    payload_report = {"manifest_id": manifest_id, "shipment_number": payload.shipment_number, "permit_number": permit.permit_number, "declaration_id": permit.declaration_id, "port_type": permit.port_type, "duty_amount": permit.duty_amount, "status": permit.status, "issued_by": permit.issued_by, "issued_at": now.isoformat()}
    synced = send_exit_permit_to_reports(payload_report, authorization)
    return {"id": permit.id, "shipment_number": payload.shipment_number, "manifest_id": manifest_id, "declaration_id": permit.declaration_id, "permit_number": permit.permit_number, "status": permit.status, "issued_by": permit.issued_by, "issued_at": now.isoformat(), "reports_synced": synced}
