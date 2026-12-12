from fastapi import FastAPI, HTTPException, status, File, UploadFile, Header, Depends
from pydantic import BaseModel
from typing import List, Optional, Literal
from database import db as mongo_db, inspection_collection, outbox_collection 
from bson import ObjectId
from bson.errors import InvalidId
import os
import httpx
import asyncio
import uuid 
from datetime import datetime
from jose import jwt, JWTError
from pathlib import Path
from fastapi.responses import Response
import mimetypes
import gridfs
from models import InspectionModel

CUSTOMS_SERVICE_URL = os.getenv("CUSTOMS_SERVICE_URL", "http://customs_service:8002")
MANIFEST_SERVICE_URL = os.getenv("MANIFEST_SERVICE_URL", "http://manifest_service:8000")



ALLOWED_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".pdf"}
InspectionStatus = Literal["Pending", "In Progress", "Passed", "Failed"]


class StatusUpdateModel(BaseModel):
  status: InspectionStatus
  notes: Optional[str] = None


app = FastAPI(title="Port Inspection Service")

MAX_UPLOAD_BYTES = 10 * 1024 * 1024
inspection_files = gridfs.GridFS(mongo_db, collection="inspection_files")


@app.get("/uploads/{filename}")
def get_upload(filename: str):
  item = inspection_files.find_one({"filename": filename})
  if item is None:
    raise HTTPException(status_code=404, detail="Attachment not found")
  return Response(item.read(), media_type=mimetypes.guess_type(filename)[0] or "application/octet-stream")


JWT_SECRET = os.getenv("JWT_SECRET", "super-secret-port-key-2026")

def require_inspector(authorization: str | None = Header(default=None)):
  if not authorization or not authorization.startswith("Bearer "):
    raise HTTPException(status_code=401, detail="Authentication required")
  try:
    claims = jwt.decode(authorization.split(" ", 1)[1].strip(), JWT_SECRET, algorithms=["HS256"])
  except JWTError:
    raise HTTPException(status_code=401, detail="Invalid or expired token")
  role = str(claims.get("role", "")).lower()
  if role not in {"inspector", "admin"}:
    raise HTTPException(status_code=403, detail="Only Inspector or Admin can modify inspection records")
  return {"username":claims.get("sub") or "unknown", "user_id":claims.get("user_id")}

def parse_object_id(doc_id: str) -> ObjectId:
  try:
    return ObjectId(doc_id)
  except InvalidId:
    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid ID format"
    )

# نموذج البيانات (Pydantic Model) لعملية التفتيش
class InspectionModel(BaseModel):
    cargo_id: str
    inspector_name: str = "Unassigned"
    checklist: Optional[List[str]] = None
    status: str = "Pending"
    notes: Optional[str] = None
    manifest_id: Optional[str] = None
    inspection_date: Optional[str] = None
    inspection_type: Optional[str] = None
    certificate_number: Optional[str] = None
    inspected_quantity: Optional[float] = None
    discrepancies: Optional[str] = None
    recommendation: Optional[str] = None

# دالة مساعدة لتحويل كائن MongoDB ObjectId إلى نص (String)
def inspection_helper(inspection) -> dict:
    return {
        "id": str(inspection["_id"]),
        # Canonical shipment identifier is shipment_number; cargo_id is kept
        # for backward compatibility with existing inspection documents.
        "cargo_id": inspection.get("cargo_id") or inspection.get("shipment_number"),
        "shipment_number": inspection.get("shipment_number") or inspection.get("cargo_id"),
        "manifest_id": inspection.get("manifest_id"),
        "inspector_name": inspection.get("inspector_name"),
        "status": inspection.get("status", "Pending"),
        "notes": inspection.get("notes"),
        "inspection_date": inspection.get("inspection_date"),
        "inspection_type": inspection.get("inspection_type"),
        "certificate_number": inspection.get("certificate_number"),
        "inspected_quantity": inspection.get("inspected_quantity"),
        "discrepancies": inspection.get("discrepancies"),
        "recommendation": inspection.get("recommendation"),
        "attachments": inspection.get("attachments", []),
        "checklist": inspection.get("checklist", []),
        "inspector_user_id": inspection.get("inspector_user_id"),
    }

def build_customs_payload(inspection_doc: dict) -> dict:
  cargo_id = str(inspection_doc.get("cargo_id") or "")
  current_status = inspection_doc.get("status", "Pending")
  customs_action = "Allow" if current_status == "Passed" else "Hold"

  return {
      "cargo_id": cargo_id,
      "shipment_number": str(inspection_doc.get("shipment_number") or cargo_id),
      "manifest_id": str(inspection_doc.get("manifest_id") or ""),
      "tracking_number": cargo_id,
      "declaration_number": f"DEC-{cargo_id}",
      "item_description": inspection_doc.get("notes") or "General Cargo",
      "assessment_status": "Pending",
      "inspection_status": current_status,
      "customs_action": customs_action,
  }


def enqueue_customs_outbox(inspection_id, inspection_doc: dict):
  outbox_doc = {
      "inspection_id": str(inspection_id),
      "target_url": f"{CUSTOMS_SERVICE_URL}/customs/",
      "payload": build_customs_payload(inspection_doc),
      "status": "pending",
      "retries": 0,
      "last_error": None,
  }
  return outbox_collection.insert_one(outbox_doc).inserted_id


async def dispatch_outbox_item(outbox_doc: dict) -> bool:
  target_url = outbox_doc.get("target_url") or f"{CUSTOMS_SERVICE_URL}/customs/"
  payload = outbox_doc.get("payload") or {}

  try:
    async with httpx.AsyncClient(timeout=5.0) as client:
      response = await client.post(target_url, json=payload)
      response.raise_for_status()

    outbox_collection.update_one(
        {"_id": outbox_doc["_id"]},
        {"$set": {"status": "sent", "last_error": None}},
    )
    return True
  except httpx.HTTPError as exc:
    outbox_collection.update_one(
        {"_id": outbox_doc["_id"]},
        {
            "$set": {"status": "pending", "last_error": str(exc)},
            "$inc": {"retries": 1},
        },
    )
    print(f"Outbox pending for event {outbox_doc.get('_id')}: {exc}")
    return False


async def process_pending_outbox() -> dict:
  pending_items = list(outbox_collection.find({"status": {"$ne": "sent"}}))
  sent_count = 0
  for item in pending_items:
    if await dispatch_outbox_item(item):
      sent_count += 1
  return {
      "total_pending": len(pending_items),
      "sent_now": sent_count,
  }


async def outbox_background_worker():
  while True:
    await asyncio.sleep(10)
    await process_pending_outbox()


@app.on_event("startup")
async def on_startup():
  asyncio.create_task(outbox_background_worker())



@app.get("/")
def inspection_root():
    return {"message": "Inspection Service is running and connected to MongoDB (inspection_db)"}

#1. إنشاء سجل تفتيش (الافتراضي Pending إذا لم تُرسل حالة)
@app.post("/inspections/", status_code=status.HTTP_201_CREATED)
async def create_inspection(inspection: InspectionModel, current_user=Depends(require_inspector)):
  try:
    async with httpx.AsyncClient(timeout=5.0) as client:
      shipments_response = await client.get(f"{MANIFEST_SERVICE_URL}/shipments/")
      shipments_response.raise_for_status()
      shipment = next((x for x in shipments_response.json() if str(x.get("shipment_number") or x.get("id")) == inspection.cargo_id), None)
      if not shipment or str(shipment.get("manifest_id") or "") != str(inspection.manifest_id or ""):
        raise HTTPException(404, "الشحنة غير موجودة أو لا تتبع المانيفست المحدد")
      manifests_response = await client.get(f"{MANIFEST_SERVICE_URL}/cargo/")
      manifests_response.raise_for_status()
      manifest = next((x for x in manifests_response.json() if str(x.get("tracking_number") or x.get("id")) == str(inspection.manifest_id or "")), None)
      if not manifest or manifest.get("status") not in {"Approved", "Cleared", "PartiallyReleased", "Released", "معتمد"}:
        raise HTTPException(409, "لا تظهر الشحنة للتفتيش قبل اعتماد المانيفست من إدارة الميناء")
  except HTTPException:
    raise
  except httpx.HTTPError as exc:
    raise HTTPException(503, "تعذر التحقق من اعتماد المانيفست حالياً") from exc
  existing_passed = inspection_collection.find_one({"cargo_id": inspection.cargo_id, "status": "Passed"})
  if existing_passed:
    raise HTTPException(409, "تمت الموافقة على معاينة هذه الشحنة بالفعل")
  if inspection.status == "Failed" and not (inspection.notes or "").strip():
    raise HTTPException(422, "يجب تسجيل سبب رفض المعاينة في الملاحظات")
  inspection_dict = inspection.model_dump()
  # Timestamp is generated by the service; client/local date input is ignored.
  inspection_dict["inspection_date"] = datetime.now().astimezone().isoformat(timespec="seconds")
  inspection_dict["inspector_name"] = current_user["username"]
  inspection_dict["inspector_user_id"] = current_user.get("user_id")
  if inspection_dict.get("status") == "Passed" and not inspection_dict.get("certificate_number"):
    inspection_dict["certificate_number"] = f"INS-{datetime.utcnow().year}-{uuid.uuid4().hex[:8].upper()}"
  if not inspection_dict.get("status"):
    inspection_dict["status"] = "Pending"
  inspection_dict.setdefault("attachments", [])

  # Update the placeholder automatically created with the manifest instead of
  # leaving a duplicate Pending inspection beside the real inspection record.
  # A placeholder may only be claimed by the exact shipment. A manifest can
  # contain multiple shipments, so matching by manifest_id is unsafe.
  placeholder = inspection_collection.find_one({
      "inspector_name": "Unassigned",
      "status": "Pending",
      "cargo_id": inspection_dict.get("cargo_id"),
  })
  if placeholder:
    inspection_collection.update_one({"_id": placeholder["_id"]}, {"$set": inspection_dict})
    inspection_id = placeholder["_id"]
  else:
    inspection_id = inspection_collection.insert_one(inspection_dict).inserted_id
  created_inspection = inspection_collection.find_one({"_id": inspection_id})

  # Notify customs when the submitted inspection has a final result.
  if created_inspection.get("status") in {"Passed", "Failed"}:
    outbox_id = enqueue_customs_outbox(inspection_id, created_inspection)
    outbox_doc = outbox_collection.find_one({"_id": outbox_id})
    await dispatch_outbox_item(outbox_doc)

  return {
      "message": "Inspection record created successfully",
      "data": inspection_helper(created_inspection),
  }


# 2. تحديث حالة التفتيش (Pending -> In Progress -> Passed / Failed)
@app.patch("/inspections/{inspection_id}/status")
async def update_inspection_status(
    inspection_id: str, body: StatusUpdateModel, current_user=Depends(require_inspector)
):
  obj_id = parse_object_id(inspection_id)
  existing = inspection_collection.find_one({"_id": obj_id})
  if not existing:
    raise HTTPException(
        status_code=status.HTTP_404_NOT_FOUND, detail="Inspection not found"
    )

  update_fields = {"status": body.status}
  if body.status == "Passed" and not existing.get("certificate_number"):
    update_fields["certificate_number"] = f"INS-{datetime.utcnow().year}-{uuid.uuid4().hex[:8].upper()}"
  if body.notes is not None:
    update_fields["notes"] = body.notes

  inspection_collection.update_one({"_id": obj_id}, {"$set": update_fields})
  updated_doc = inspection_collection.find_one({"_id": obj_id})

  outbox_status = None
  if body.status in {"Passed", "Failed"}:
    outbox_id = enqueue_customs_outbox(obj_id, updated_doc)
    outbox_doc = outbox_collection.find_one({"_id": outbox_id})
    sent = await dispatch_outbox_item(outbox_doc)
    outbox_status = "sent" if sent else "pending"

  return {
      "message": "Inspection status updated successfully",
      "customs_sync_status": outbox_status,
      "data": inspection_helper(updated_doc),
  }


# 3. رفع صورة أو تقرير PDF وتخزين رابطه في قاعدة البيانات
@app.post(
    "/inspections/{inspection_id}/attachments",
    status_code=status.HTTP_201_CREATED,
)
async def upload_inspection_attachment(
    inspection_id: str, file: UploadFile = File(...), current_user=Depends(require_inspector)
):
  obj_id = parse_object_id(inspection_id)
  existing = inspection_collection.find_one({"_id": obj_id})
  if not existing:
    raise HTTPException(
        status_code=status.HTTP_404_NOT_FOUND, detail="Inspection not found"
    )

  ext = Path(file.filename or "").suffix.lower()
  if ext not in ALLOWED_EXTENSIONS:
    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail="Unsupported file type. Allowed: jpg, jpeg, png, webp, pdf",
    )

  stored_name = f"{uuid.uuid4().hex}{ext}"
  content = await file.read()
  if not content or len(content) > MAX_UPLOAD_BYTES:
    raise HTTPException(status_code=413, detail="الملف فارغ أو يتجاوز 10 ميجابايت")
  inspection_files.put(content, filename=stored_name)

  attachment_record = {
      "filename": file.filename,
      "stored_name": stored_name,
      "content_type": file.content_type,
      "url": f"/uploads/{stored_name}",
  }

  inspection_collection.update_one(
      {"_id": obj_id}, {"$push": {"attachments": attachment_record}}
  )
  updated_doc = inspection_collection.find_one({"_id": obj_id})

  return {
      "message": "Attachment uploaded successfully",
      "attachment": attachment_record,
      "data": inspection_helper(updated_doc),
  }


# 4. استعراض جميع عمليات التفتيش
@app.get("/inspections/", response_model=List[dict])
def get_all_inspections():
  return [inspection_helper(doc) for doc in inspection_collection.find().sort("_id", -1)]


# 5. معالجة المهام المعلقة في outbox يدوياً
@app.post("/inspections/process-outbox")
async def trigger_outbox_processing():
    return await process_pending_outbox()

#  ربط خدمة التفتيش بخدمة الجمارك 
@app.get("/inspections/{cargo_id}")
def get_inspection_by_cargo_id(cargo_id: str):
  inspection = inspection_collection.find_one({"cargo_id": cargo_id})
  if not inspection:
    raise HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail=f"No inspection record found for cargo_id '{cargo_id}'",
    )
  return inspection_helper(inspection)
