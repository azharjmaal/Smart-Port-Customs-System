import os
from urllib.parse import unquote
from typing import Optional
from fastapi import Depends, FastAPI, HTTPException, status, Header
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session
from sqlalchemy import text, func
import httpx
from datetime import datetime, timezone
from jose import jwt, JWTError
from database import SessionLocal, engine
import models

JWT_SECRET = os.getenv("JWT_SECRET", "super-secret-port-key-2026")

def require_port_or_admin(authorization: str | None = Header(default=None)):
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(401, "Authentication required")
    try:
        claims = jwt.decode(authorization.split(" ", 1)[1].strip(), JWT_SECRET, algorithms=["HS256"])
    except JWTError:
        raise HTTPException(401, "Invalid or expired token")
    if str(claims.get("role", "")).lower() not in {"port", "admin"}:
        raise HTTPException(403, "Only Port or Admin can perform this action")
    return claims

INSPECTION_SERVICE_URL = os.getenv("INSPECTION_SERVICE_URL", "http://inspection_service:8001")
CUSTOMS_SERVICE_URL = os.getenv("CUSTOMS_SERVICE_URL", "http://customs_service:8002")
AUTH_SERVICE_URL = os.getenv("AUTH_SERVICE_URL", "http://auth_service:8003")
INTERNAL_SERVICE_TOKEN = os.getenv("INTERNAL_SERVICE_TOKEN", "super-secret-internal-key-123")
models.Base.metadata.create_all(bind=engine)

# Additive migration for installations that already have the original cargo table.
with engine.begin() as conn:
    existing = {row[1] for row in conn.execute(text("PRAGMA table_info(cargo)"))} if engine.dialect.name == "sqlite" else set()
    if engine.dialect.name == "postgresql":
        columns = {
            "vessel": "VARCHAR", "voyage": "VARCHAR", "agent": "VARCHAR", "eta": "VARCHAR", "reception_port": "VARCHAR",
            "submitted_at": "VARCHAR", "containers": "INTEGER", "status": "VARCHAR DEFAULT 'Pending'", "broker_user_id": "INTEGER", "broker_username": "VARCHAR",
            "port_fees_amount": "FLOAT", "port_fees_currency": "VARCHAR", "port_fees_paid": "BOOLEAN DEFAULT FALSE",
            "final_release_number": "VARCHAR", "final_released_at": "VARCHAR", "final_released_by": "VARCHAR",
        }
        for name, definition in columns.items():
            conn.execute(text(f"ALTER TABLE cargo ADD COLUMN IF NOT EXISTS {name} {definition}"))
        shipment_columns = {"goods_type":"VARCHAR", "goods_category":"VARCHAR", "goods_item":"VARCHAR", "goods_specifications":"TEXT", "quantity_unit":"VARCHAR DEFAULT 'عدد'", "weight_unit":"VARCHAR DEFAULT 'كجم'", "hs_code_status":"VARCHAR DEFAULT 'NeedsReview'", "hs_code_source":"VARCHAR", "hs_code_approved_by":"VARCHAR", "hs_code_approved_at":"VARCHAR", "final_release_number": "VARCHAR", "final_released_at": "VARCHAR", "final_released_by": "VARCHAR", "exit_permit_number":"VARCHAR", "gate_out_at":"VARCHAR", "gate_out_by":"VARCHAR", "port_fees_amount": "FLOAT", "port_fees_currency": "VARCHAR", "port_fees_paid": "BOOLEAN DEFAULT FALSE", "assigned_broker_user_id": "INTEGER", "assigned_broker_username": "VARCHAR"}
        for name, definition in shipment_columns.items():
            conn.execute(text(f"ALTER TABLE shipments ADD COLUMN IF NOT EXISTS {name} {definition}"))
        # Preserve old manifest-level fee settlements only where there is exactly one shipment.
        conn.execute(text("""UPDATE shipments s SET port_fees_amount=c.port_fees_amount,
            port_fees_currency=c.port_fees_currency, port_fees_paid=c.port_fees_paid
            FROM cargo c WHERE s.manifest_id=c.tracking_number AND s.port_fees_amount IS NULL
            AND c.port_fees_amount IS NOT NULL AND (SELECT COUNT(*) FROM shipments x WHERE x.manifest_id=c.tracking_number)=1"""))
        # Normalize legacy final-release rows so the visible state matches the completed workflow.
        conn.execute(text("""UPDATE cargo SET status='Released',
            final_release_number = CASE WHEN final_release_number LIKE 'REL-%' THEN
              'FR-' || COALESCE(NULLIF(SUBSTRING(final_released_at FROM 1 FOR 4), ''), TO_CHAR(CURRENT_DATE, 'YYYY')) || '-' || LPAD(id::text, 6, '0')
              ELSE final_release_number END,
            final_released_by = COALESCE(final_released_by, 'unknown')
            WHERE final_release_number IS NOT NULL"""))

# Additive SQLite migration for existing installations; no records are rewritten or dropped.
if engine.dialect.name == "sqlite":
    with engine.begin() as conn:
        existing_cargo = {row[1] for row in conn.execute(text("PRAGMA table_info(cargo)"))}
        for name, definition in {"broker_user_id":"INTEGER", "broker_username":"VARCHAR"}.items():
            if name not in existing_cargo:
                conn.execute(text(f"ALTER TABLE cargo ADD COLUMN {name} {definition}"))
        existing_shipments = {row[1] for row in conn.execute(text("PRAGMA table_info(shipments)"))}
        additions = {"goods_type":"VARCHAR", "goods_category":"VARCHAR", "goods_item":"VARCHAR", "goods_specifications":"TEXT", "quantity_unit":"VARCHAR NOT NULL DEFAULT 'عدد'", "weight_unit":"VARCHAR NOT NULL DEFAULT 'كجم'", "hs_code_status":"VARCHAR NOT NULL DEFAULT 'NeedsReview'", "hs_code_source":"VARCHAR", "hs_code_approved_by":"VARCHAR", "hs_code_approved_at":"VARCHAR", "exit_permit_number":"VARCHAR", "gate_out_at":"VARCHAR", "gate_out_by":"VARCHAR", "assigned_broker_user_id":"INTEGER", "assigned_broker_username":"VARCHAR"}
        for name, definition in additions.items():
            if name not in existing_shipments:
                conn.execute(text(f"ALTER TABLE shipments ADD COLUMN {name} {definition}"))

# One manifest per voyage: add a case-insensitive unique index only when legacy data is clean.
with engine.begin() as conn:
    if engine.dialect.name == "postgresql":
        duplicate_voyages = conn.execute(text("""SELECT LOWER(TRIM(voyage)), COUNT(*) FROM cargo
            WHERE voyage IS NOT NULL AND TRIM(voyage) <> '' GROUP BY LOWER(TRIM(voyage)) HAVING COUNT(*) > 1""")).fetchall()
        if not duplicate_voyages:
            conn.execute(text("""CREATE UNIQUE INDEX IF NOT EXISTS uq_cargo_voyage_normalized
                ON cargo (LOWER(TRIM(voyage))) WHERE voyage IS NOT NULL AND TRIM(voyage) <> ''"""))
        else:
            print(f"WARNING: duplicate voyage numbers exist; unique voyage index was not created: {duplicate_voyages}")

app = FastAPI(title="Manifest & Port Service")

class CargoCreate(BaseModel):
    tracking_number: Optional[str] = None
    description: Optional[str] = None
    shipper: Optional[str] = None
    consignee: Optional[str] = None
    commodity: Optional[str] = None
    quantity: Optional[int] = None
    weight: Optional[float] = None
    origin_port: Optional[str] = None
    shipping_date: Optional[str] = None
    destination: Optional[str] = None
    reception_port: Optional[str] = None
    customs_broker: Optional[str] = None
    broker_user_id: Optional[int] = Field(default=None, gt=0)
    vessel: Optional[str] = None
    voyage: Optional[str] = None
    agent: Optional[str] = None
    eta: Optional[str] = None
    submitted_at: Optional[str] = None
    containers: Optional[int] = None

class ShipmentCreate(BaseModel):
    shipment_number: Optional[str] = None
    goods_description: str = Field(min_length=2)
    goods_type: Optional[str] = None
    goods_category: Optional[str] = None
    goods_item: Optional[str] = None
    goods_specifications: Optional[str] = None
    commodity: Optional[str] = None
    hs_code: Optional[str] = None
    quantity: int = Field(gt=0)
    quantity_unit: str = "عدد"
    weight: Optional[float] = Field(default=None, gt=0)
    weight_unit: str = "كجم"
    goods_value: Optional[float] = Field(default=None, ge=0)
    currency: str = "USD"
    broker_user_id: Optional[int] = None

class BrokerAssignmentBody(BaseModel):
    broker_user_id: int = Field(gt=0)
    reason: str = Field(min_length=3, max_length=500)

class StatusBody(BaseModel):
    status: str

class FeesBody(BaseModel):
    amount: float = Field(gt=0)
    currency: str = Field(min_length=3, max_length=3)
    description: str = "رسوم خدمات الميناء"

class ReleaseBody(BaseModel):
    permit_number: Optional[str] = None
    released_by: Optional[str] = None


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def cargo_out(row):
    return {
        "id": row.tracking_number,
        "tracking_number": row.tracking_number,
        "description": row.description,
        "shipper": row.shipper,
        "consignee": row.consignee,
        "commodity": row.commodity,
        "quantity": row.quantity,
        "weight": row.weight,
        "origin_port": row.origin_port,
        "shipping_date": row.shipping_date,
        "destination": row.destination,
        "reception_port": getattr(row, "reception_port", None) or row.destination,
        "customs_broker": row.customs_broker,
        "broker_user_id": getattr(row, "broker_user_id", None),
        "broker_username": getattr(row, "broker_username", None) or row.customs_broker,
        "vessel": row.vessel,
        "voyage": row.voyage,
        "agent": row.agent,
        "eta": row.eta,
        "submitted_at": row.submitted_at,
        "containers": row.containers,
        "status": row.status or "Pending",
        "port_fees_amount": row.port_fees_amount,
        "port_fees_currency": getattr(row, "port_fees_currency", None),
        "port_fees_paid": bool(row.port_fees_paid),
        "final_release_number": row.final_release_number,
        "final_released_at": row.final_released_at,
        "final_released_by": getattr(row, "final_released_by", None),
    }

@app.get("/cargo/")
def list_cargo(db: Session = Depends(get_db)):
    rows = db.query(models.Cargo).order_by(models.Cargo.id.desc()).all()
    return [cargo_out(row) for row in rows]

@app.get("/cargo/{tracking_number}/details")
def get_manifest_details(tracking_number: str, db: Session = Depends(get_db), x_user_id: str | None = Header(default=None), x_user_role: str | None = Header(default=None)):
    manifest = db.query(models.Cargo).filter(models.Cargo.tracking_number == tracking_number).first()
    if not manifest:
        raise HTTPException(404, "Manifest not found")
    shipments = apply_broker_scope(db.query(models.Shipment), x_user_id, x_user_role).filter(models.Shipment.manifest_id == tracking_number).order_by(models.Shipment.id.asc()).all()
    return {"manifest": cargo_out(manifest), "shipments": [shipment_out(x) for x in shipments]}


@app.post("/cargo/", status_code=status.HTTP_201_CREATED)
def create_cargo(body: CargoCreate, db: Session = Depends(get_db)):
    tracking_number = (body.tracking_number or "").strip()
    if not tracking_number:
        raise HTTPException(status_code=422, detail="tracking_number is required")
    if body.submitted_at and body.eta:
        try:
            submitted = datetime.fromisoformat(body.submitted_at[:10]).date()
            eta_date = datetime.fromisoformat(body.eta.replace("Z", "+00:00")).date() if "T" in body.eta else datetime.fromisoformat(body.eta[:10]).date()
        except ValueError:
            raise HTTPException(status_code=422, detail="صيغة تاريخ التقديم أو الوصول غير صحيحة")
        if submitted >= eta_date:
            raise HTTPException(status_code=422, detail="يجب أن يكون تاريخ تقديم المانيفست قبل تاريخ الوصول المتوقع")
    if not body.broker_user_id:
        raise HTTPException(status_code=422, detail="اختاري المخلص الجمركي المسؤول عن المانيفست")
    broker = None
    if body.broker_user_id:
        try:
            broker_response = httpx.get(f"{AUTH_SERVICE_URL}/auth/internal/customs-brokers/{body.broker_user_id}", headers={"X-Service-Key": INTERNAL_SERVICE_TOKEN}, timeout=5)
            broker_response.raise_for_status(); broker = broker_response.json()
        except httpx.HTTPStatusError as exc:
            raise HTTPException(status_code=422, detail="حساب المخلص المحدد غير نشط أو لا يحمل دور المخلص الجمركي") from exc
        except httpx.RequestError as exc:
            raise HTTPException(status_code=503, detail="تعذر التحقق من حساب المخلص حالياً") from exc
    if db.query(models.Cargo).filter(models.Cargo.tracking_number == tracking_number).first():
        raise HTTPException(status_code=409, detail="Manifest tracking number already exists")
    voyage = (body.voyage or "").strip()
    if voyage and db.query(models.Cargo).filter(
        func.lower(func.trim(models.Cargo.voyage)) == voyage.casefold()
    ).first():
        raise HTTPException(status_code=409, detail="A manifest is already registered for this voyage")
    values = body.model_dump(exclude={"tracking_number", "broker_user_id"})
    if broker:
        values["broker_user_id"] = broker["id"]; values["broker_username"] = broker["username"]; values["customs_broker"] = broker["username"]
    row = models.Cargo(tracking_number=tracking_number, status="Pending", **values)
    db.add(row)
    try:
        db.commit()
    except Exception:
        db.rollback()
        raise
    db.refresh(row)
    return cargo_out(row)


@app.patch("/cargo/{tracking_number}/status")
def update_manifest_status(
    tracking_number: str,
    body: StatusBody,
    db: Session = Depends(get_db),
    current_user=Depends(require_port_or_admin),
):
    row = db.query(models.Cargo).filter(models.Cargo.tracking_number == tracking_number).first()
    if not row:
        raise HTTPException(status_code=404, detail="Manifest not found")
    allowed_statuses = {"Pending", "Cleared", "Approved"}
    if body.status not in allowed_statuses:
        raise HTTPException(status_code=422, detail="Unsupported manifest status")
    if row.status in {"Released", "PartiallyReleased"} and body.status != row.status:
        raise HTTPException(status_code=409, detail="A released manifest cannot be moved back to an earlier status")
    row.status = body.status
    db.commit()
    db.refresh(row)
    return cargo_out(row)


def shipment_out(row):
    return {"id": row.shipment_number, "shipment_number": row.shipment_number,
            "manifest_id": row.manifest_id, "goods_description": row.goods_description,
            "commodity": row.commodity, "goods_type": getattr(row, "goods_type", None), "goods_category": getattr(row, "goods_category", None),
            "goods_item": getattr(row, "goods_item", None), "goods_specifications": getattr(row, "goods_specifications", None),
            "hs_code": row.hs_code, "hs_code_status": getattr(row, "hs_code_status", "NeedsReview"),
            "hs_code_source": getattr(row, "hs_code_source", None), "hs_code_approved_by": getattr(row, "hs_code_approved_by", None),
            "hs_code_approved_at": getattr(row, "hs_code_approved_at", None), "quantity": row.quantity, "quantity_unit": getattr(row, "quantity_unit", "عدد"),
            "weight": row.weight, "weight_unit": getattr(row, "weight_unit", "كجم"), "goods_value": row.goods_value, "currency": row.currency,
            "port_fees_amount": row.port_fees_amount, "port_fees_currency": row.port_fees_currency, "port_fees_paid": bool(row.port_fees_paid),
            "status": row.status, "final_release_number": row.final_release_number,
            "final_released_at": row.final_released_at, "final_released_by": row.final_released_by,
            "exit_permit_number": getattr(row, "exit_permit_number", None), "gate_out_at": getattr(row, "gate_out_at", None), "gate_out_by": getattr(row, "gate_out_by", None),
            "created_at": row.created_at, "assigned_broker_user_id": getattr(row, "assigned_broker_user_id", None),
            "assigned_broker_username": getattr(row, "assigned_broker_username", None)}

def apply_broker_scope(query, user_id: str | None, user_role: str | None):
    if (user_role or "").lower() == "customsofficer":
        if not user_id or not user_id.isdigit():
            raise HTTPException(403, "تعذر تحديد حساب المخلص؛ يرجى تسجيل الدخول مجدداً")
        query = query.filter(models.Shipment.assigned_broker_user_id == int(user_id))
    return query


@app.get("/shipments/")
def list_shipments(manifest_id: Optional[str] = None, db: Session = Depends(get_db), x_user_id: str | None = Header(default=None), x_user_role: str | None = Header(default=None)):
    query = apply_broker_scope(db.query(models.Shipment), x_user_id, x_user_role)
    if manifest_id:
        query = query.filter(models.Shipment.manifest_id == manifest_id)
    return [shipment_out(row) for row in query.order_by(models.Shipment.id.desc()).all()]

@app.get("/cargo/{manifest_id}/shipments")
def get_manifest_shipments(manifest_id: str, db: Session = Depends(get_db), x_user_id: str | None = Header(default=None), x_user_role: str | None = Header(default=None)):
    manifest = db.query(models.Cargo).filter(models.Cargo.tracking_number == manifest_id).first()
    if not manifest:
        raise HTTPException(404, "Manifest not found")
    query = apply_broker_scope(db.query(models.Shipment), x_user_id, x_user_role).filter(models.Shipment.manifest_id == manifest_id)
    return [shipment_out(row) for row in query.order_by(models.Shipment.id.asc()).all()]

@app.get("/shipments/{shipment_number}")
def get_shipment(shipment_number: str, db: Session = Depends(get_db), x_user_id: str | None = Header(default=None), x_user_role: str | None = Header(default=None)):
    query = apply_broker_scope(db.query(models.Shipment), x_user_id, x_user_role)
    row = query.filter(models.Shipment.shipment_number == shipment_number).first()
    if not row:
        raise HTTPException(404, "الشحنة غير موجودة أو غير مسندة إلى حسابك")
    return shipment_out(row)


@app.post("/cargo/{manifest_id}/shipments", status_code=status.HTTP_201_CREATED)
def add_manifest_shipment(manifest_id: str, body: ShipmentCreate, db: Session = Depends(get_db), current_user=Depends(require_port_or_admin)):
    manifest = db.query(models.Cargo).filter(models.Cargo.tracking_number == manifest_id).first()
    if not manifest:
        raise HTTPException(404, "Manifest not found")
    if (manifest.status or "Pending") not in {"Pending", "قيد المراجعة"}:
        raise HTTPException(409, "لا يمكن إضافة شحنة بعد اعتماد المانيفست أو إرساله للجمارك؛ افتح طلب تعديل للمانيفست عبر إدارة الميناء.")
    number = body.shipment_number or f"SHP-{manifest.id:06d}-{(db.query(models.Shipment).filter(models.Shipment.manifest_id == manifest_id).count()+1):04d}"
    if db.query(models.Shipment).filter(models.Shipment.shipment_number == number).first():
        raise HTTPException(409, "Shipment number already exists")
    duplicate = db.query(models.Shipment).filter(
        models.Shipment.manifest_id == manifest_id,
        func.lower(func.trim(models.Shipment.goods_description)) == body.goods_description.strip().casefold(),
        func.coalesce(models.Shipment.commodity, "") == (body.commodity or ""),
        models.Shipment.quantity == body.quantity,
        func.coalesce(models.Shipment.hs_code, "") == (body.hs_code or "")
    ).first()
    if duplicate:
        raise HTTPException(409, "A shipment with the same manifest, description, category, quantity and HS code already exists")
    if not getattr(manifest, "broker_user_id", None):
        raise HTTPException(422, "يجب إسناد مخلص جمركي للمانيفست أولاً")
    broker_id = manifest.broker_user_id
    broker_name = getattr(manifest, "broker_username", None) or manifest.customs_broker
    row = models.Shipment(shipment_number=number, manifest_id=manifest_id,
        assigned_broker_user_id=broker_id, assigned_broker_username=broker_name,
        **body.model_dump(exclude={"shipment_number", "broker_user_id"}))
    db.add(row)
    db.flush()
    db.add(models.BrokerAssignmentLog(
        shipment_number=number, previous_broker_user_id=None, previous_broker_username=None,
        new_broker_user_id=broker_id, new_broker_username=broker_name,
        reason="الإسناد الموروث من المانيفست عند تسجيل الشحنة",
        changed_by_user_id=str(current_user.get("user_id", "unknown")),
        changed_by_username=str(current_user.get("sub", "unknown")),
        changed_at=datetime.now(timezone.utc).isoformat(),
    ))
    db.commit(); db.refresh(row)
    return shipment_out(row)

@app.patch("/shipments/{shipment_number}/broker-assignment")
def change_shipment_broker(shipment_number: str, body: BrokerAssignmentBody, db: Session = Depends(get_db), current_user=Depends(require_port_or_admin), x_user_id: str | None = Header(default=None), x_user_name: str | None = Header(default=None)):
    shipment = db.query(models.Shipment).filter(models.Shipment.shipment_number == shipment_number).first()
    if not shipment:
        raise HTTPException(404, "الشحنة غير موجودة")
    try:
        response = httpx.get(f"{AUTH_SERVICE_URL}/auth/internal/customs-brokers/{body.broker_user_id}", headers={"X-Service-Key": INTERNAL_SERVICE_TOKEN}, timeout=5)
        response.raise_for_status(); broker = response.json()
    except httpx.HTTPStatusError as exc:
        raise HTTPException(422, "حساب المخلص المحدد غير نشط أو لا يحمل دور المخلص الجمركي") from exc
    except httpx.RequestError as exc:
        raise HTTPException(503, "تعذر التحقق من حساب المخلص حالياً") from exc
    log = models.BrokerAssignmentLog(shipment_number=shipment_number,
        previous_broker_user_id=shipment.assigned_broker_user_id, previous_broker_username=shipment.assigned_broker_username,
        new_broker_user_id=broker["id"], new_broker_username=broker["username"], reason=body.reason.strip(),
        changed_by_user_id=str(x_user_id or "unknown"), changed_by_username=unquote(str(x_user_name or "unknown")),
        changed_at=datetime.now(timezone.utc).isoformat())
    shipment.assigned_broker_user_id=broker["id"]; shipment.assigned_broker_username=broker["username"]
    db.add(log); db.commit(); db.refresh(shipment)
    return {"message":"تم تحديث المخلص المسند للشحنة", "shipment":shipment_out(shipment), "assignment": {"previous_broker_user_id":log.previous_broker_user_id,"previous_broker_username":log.previous_broker_username,"new_broker_user_id":log.new_broker_user_id,"new_broker_username":log.new_broker_username,"reason":log.reason,"changed_by":log.changed_by_username,"changed_at":log.changed_at}}


@app.get("/shipments/{shipment_number}/broker-assignment-history")
def shipment_broker_history(shipment_number: str, db: Session = Depends(get_db), current_user=Depends(require_port_or_admin)):
    rows=db.query(models.BrokerAssignmentLog).filter(models.BrokerAssignmentLog.shipment_number==shipment_number).order_by(models.BrokerAssignmentLog.id.desc()).all()
    return [{"previous_broker_user_id":x.previous_broker_user_id,"previous_broker_username":x.previous_broker_username,"new_broker_user_id":x.new_broker_user_id,"new_broker_username":x.new_broker_username,"reason":x.reason,"changed_by_user_id":x.changed_by_user_id,"changed_by_username":x.changed_by_username,"changed_at":x.changed_at} for x in rows]


@app.post("/shipments/{shipment_number}/customs-release")
def record_customs_final_release(shipment_number: str, body: dict, x_service_key: str | None = Header(default=None), db: Session = Depends(get_db)):
    expected = os.getenv("INTERNAL_SERVICE_TOKEN", "super-secret-internal-key-123")
    if x_service_key != expected:
        raise HTTPException(403, "Internal service authorization required")
    shipment = db.query(models.Shipment).filter(models.Shipment.shipment_number == shipment_number).first()
    if not shipment:
        raise HTTPException(404, "Shipment not found")
    if shipment.final_release_number:
        return shipment_out(shipment)
    manifest = db.query(models.Cargo).filter(models.Cargo.tracking_number == shipment.manifest_id).first()
    if not manifest or manifest.status not in {"Approved", "Cleared", "معتمد", "PartiallyReleased"}:
        raise HTTPException(409, "Manifest must be approved before customs final release")
    from datetime import datetime, timezone
    now = datetime.now(timezone.utc)
    shipment.final_release_number = f"FR-{now.year}-{shipment.id:06d}"
    shipment.final_released_at = now.isoformat()
    shipment.final_released_by = str(body.get("released_by") or "customs")
    shipment.status = "CustomsReleased"
    db.flush()
    siblings = db.query(models.Shipment).filter(models.Shipment.manifest_id == shipment.manifest_id).all()
    released_count = sum(1 for item in siblings if item.final_release_number)
    manifest.status = "Released" if released_count == len(siblings) and siblings else "PartiallyReleased"
    db.commit(); db.refresh(shipment); db.refresh(manifest)
    result = shipment_out(shipment)
    result["manifest_status"] = manifest.status
    result["manifest_release_summary"] = {"total_shipments":len(siblings),"customs_released_shipments":released_count}
    return result

@app.post("/shipments/{shipment_number}/gate-out")
def complete_shipment_gate_out(shipment_number: str, body: dict, db: Session = Depends(get_db), current_user=Depends(require_port_or_admin)):
    shipment = db.query(models.Shipment).filter(models.Shipment.shipment_number == shipment_number).first()
    if not shipment: raise HTTPException(404, "Shipment not found")
    if not shipment.final_release_number: raise HTTPException(409, "لا يوجد إفراج جمركي نهائي لهذه الشحنة")
    if not shipment.port_fees_paid: raise HTTPException(409, "لم يتم تأكيد سداد رسوم الميناء")
    permit_number = str(body.get("permit_number") or "")
    if not permit_number: raise HTTPException(422, "رقم إذن الخروج مطلوب")
    try:
        response = httpx.get(f"{CUSTOMS_SERVICE_URL}/customs/exit-permits", timeout=5.0); response.raise_for_status()
        permit = next((x for x in response.json() if str(x.get("permit_number")) == permit_number and str(x.get("shipment_number")) == shipment_number and x.get("status") == "Issued"), None)
    except httpx.HTTPError as exc: raise HTTPException(503, f"تعذر التحقق من إذن الخروج: {exc}")
    if not permit: raise HTTPException(409, "إذن الخروج لا يطابق الشحنة أو غير صادر")
    if shipment.gate_out_at: return shipment_out(shipment)
    from datetime import datetime, timezone
    now = datetime.now(timezone.utc)
    shipment.exit_permit_number = permit_number
    shipment.gate_out_at = now.isoformat()
    shipment.gate_out_by = str(body.get("released_by") or current_user.get("sub") or "port")
    shipment.status = "Exited"
    db.commit(); db.refresh(shipment)
    return shipment_out(shipment)

@app.patch("/shipments/{shipment_number}/release")
def legacy_shipment_release_disabled(shipment_number: str):
    raise HTTPException(410, "الإفراج الجمركي يصدر من شؤون الجمارك، وإذن الخروج يسجل عبر /shipments/{shipment_number}/gate-out")

@app.patch("/shipments/{shipment_number}/fees")
def settle_shipment_port_fees(shipment_number: str, body: FeesBody, db: Session = Depends(get_db), current_user=Depends(require_port_or_admin)):
    row = db.query(models.Shipment).filter(models.Shipment.shipment_number == shipment_number).first()
    if not row:
        raise HTTPException(404, "Shipment not found")
    if not row.final_release_number:
        raise HTTPException(409, "لا يمكن احتساب رسوم الميناء قبل صدور الإفراج الجمركي النهائي")
    currency = "SDG"
    if row.port_fees_amount and row.port_fees_currency and row.port_fees_currency.upper() != currency:
        raise HTTPException(409, "لا يمكن تجميع رسوم الميناء بعملات مختلفة في رصيد واحد؛ استخدمي عملة موحدة أو سجلاً منفصلاً")
    row.port_fees_amount = round(float(row.port_fees_amount or 0) + body.amount, 2)
    row.port_fees_currency = currency
    row.port_fees_paid = False
    db.commit(); db.refresh(row)
    return shipment_out(row)

@app.patch("/shipments/{shipment_number}/fees/confirm-payment")
def confirm_shipment_port_fees_payment(shipment_number: str, x_service_key: str | None = Header(default=None), db: Session = Depends(get_db)):
    expected = os.getenv("INTERNAL_SERVICE_TOKEN", "super-secret-internal-key-123")
    if x_service_key != expected:
        raise HTTPException(403, "Internal service authorization required")
    row = db.query(models.Shipment).filter(models.Shipment.shipment_number == shipment_number).first()
    if not row:
        raise HTTPException(404, "Shipment not found")
    row.port_fees_paid = True
    db.commit(); db.refresh(row)
    return shipment_out(row)

@app.patch("/cargo/{tracking_number}/fees")
def settle_port_fees(tracking_number: str, body: FeesBody, db: Session = Depends(get_db)):
    row = db.query(models.Cargo).filter(models.Cargo.tracking_number == tracking_number).first()
    if not row:
        raise HTTPException(404, "Manifest not found")
    row.port_fees_amount = body.amount
    row.port_fees_currency = body.currency.upper()
    row.port_fees_paid = False
    db.commit(); db.refresh(row)
    return cargo_out(row)

@app.patch("/cargo/{tracking_number}/release")
def legacy_manifest_release_disabled(tracking_number: str):
    raise HTTPException(410, "Final release is issued independently for each shipment. Use /shipments/{shipment_number}/release")
