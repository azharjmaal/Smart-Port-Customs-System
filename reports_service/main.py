from fastapi import FastAPI, HTTPException, status, Header, Depends
from pydantic import BaseModel
from typing import List, Optional
from database import reports_collection, db  # استيراد مجموعة MongoDB الخاصة بالتقارير
from bson import ObjectId
from datetime import datetime, timezone
import os 

app = FastAPI(title="Port Reports & Analytics Service")
INTERNAL_SERVICE_TOKEN = os.getenv("INTERNAL_SERVICE_TOKEN", "")

class ExitPermitReportIn(BaseModel):
    permit_number: str
    manifest_id: Optional[str] = None
    declaration_id: int
    port_type: str
    duty_amount: float
    status: str = "Issued"
    issued_by: str
    issued_at: Optional[str] = None

def verify_service_key(x_service_key: Optional[str] = Header(default=None)):
    if not INTERNAL_SERVICE_TOKEN or x_service_key != INTERNAL_SERVICE_TOKEN:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or missing X-Service-Key",
        )
    return True


# نموذج البيانات (Pydantic Model) للتقارير
class ReportModel(BaseModel):
    report_title: str
    generated_by: str
    report_type: str  # مثل: CustomsSummary, InspectionAudit, ManifestLog
    summary_data: str
    manifest_id: Optional[str] = None
    note: Optional[str] = None

# دالة مساعدة لتحويل كائن MongoDB ObjectId إلى نص (String)
def report_helper(report) -> dict:
    return {
        "id": str(report["_id"]),
        "report_title": report.get("report_title"),
        "generated_by": report.get("generated_by"),
        "report_type": report.get("report_type"),
        "summary_data": report.get("summary_data"),
        "manifest_id": report.get("manifest_id"),
        "note": report.get("note", ""),
        "created_at": report.get("created_at"),
        "note_updated_by": report.get("note_updated_by"),
        "note_updated_at": report.get("note_updated_at")
    }

@app.get("/")
def reports_root():
    return {"message": "Reports Service is running and connected to MongoDB (reports_db)"}

# 1. إنشاء وحفظ تقرير جديد
@app.post("/reports/", status_code=status.HTTP_201_CREATED)
def create_report(report: ReportModel):
    report_dict = report.model_dump()
    if report_dict.get("report_type") == "FinalRelease" and report_dict.get("manifest_id"):
        existing = reports_collection.find_one({"report_type": "FinalRelease", "manifest_id": report_dict["manifest_id"]})
        if existing:
            return {"message": "Final release report already exists", "data": report_helper(existing)}
    report_dict["created_at"] = datetime.now(timezone.utc).isoformat()
    result = reports_collection.insert_one(report_dict)

    created_report = reports_collection.find_one({"_id": result.inserted_id})
    return {
        "message": "Report generated and saved successfully",
        "data": report_helper(created_report)
    }

# 2. استعراض جميع التقارير المحفوظة
@app.get("/reports/", response_model=List[dict])
def get_all_reports():
    reports = []
    for report in reports_collection.find({"report_type": {"$ne": "activity_log"}}).sort("created_at", -1):
        reports.append(report_helper(report))
    return reports

@app.get("/reports/by-manifest/{manifest_id}")
def get_reports_by_manifest(manifest_id: str):
    return [report_helper(row) for row in reports_collection.find({"manifest_id": manifest_id}).sort("created_at", -1)]

@app.post("/reports/exit-permits", status_code=status.HTTP_201_CREATED)
def create_exit_permit_report(
    payload: ExitPermitReportIn,
    _: bool = Depends(verify_service_key),
):
    doc = payload.model_dump()
    doc["report_type"] = "exit_permit"
    doc["report_title"] = f"تقرير تصريح خروج {doc['permit_number']}"
    doc["generated_by"] = doc.get("issued_by", "customs-service")
    doc["summary_data"] = f"تصريح خروج للشحنة {doc.get('manifest_id') or 'غير محدد'}، رقم التصريح {doc['permit_number']}، الحالة {doc.get('status')}، الرسوم {doc.get('duty_amount')}"
    doc["created_at"] = doc.get("issued_at") or datetime.now(timezone.utc).isoformat()
    existing = reports_collection.find_one({"report_type": "exit_permit", "permit_number": doc["permit_number"]})
    if existing:
        reports_collection.update_one({"_id": existing["_id"]}, {"$set": {k:v for k,v in doc.items() if k != "note"}})
        saved = reports_collection.find_one({"_id": existing["_id"]})
        return {"message": "Exit permit report already exists", "permit_number": doc["permit_number"], "report_id": str(existing["_id"]), "data": report_helper(saved)}
    result = reports_collection.insert_one(doc)
    saved = reports_collection.find_one({"_id": result.inserted_id})
    return {"message": "Exit permit report synced successfully", "permit_number": doc["permit_number"], "report_id": str(result.inserted_id), "data": report_helper(saved)}



@app.patch("/reports/{report_id}/note")
def update_report_note(report_id: str, payload: dict):
    note = str(payload.get("note", ""))[:4000]
    username = str(payload.get("updated_by", "unknown"))
    try:
        oid = ObjectId(report_id)
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid report ID")
    result = reports_collection.update_one({"_id": oid}, {"$set": {"note": note, "note_updated_by": username, "note_updated_at": datetime.now(timezone.utc).isoformat()}})
    if not result.matched_count:
        raise HTTPException(status_code=404, detail="Report not found")
    return report_helper(reports_collection.find_one({"_id": oid}))

class ActivityLogIn(BaseModel):
    username: str
    name: str
    action: str
    details: str
    date: Optional[str] = None

@app.post("/reports/activity-logs", status_code=status.HTTP_201_CREATED)
def create_activity_log(payload: ActivityLogIn):
    doc = payload.model_dump()
    doc["report_type"] = "activity_log"
    result = db["activity_logs"].insert_one(doc)
    saved = db["activity_logs"].find_one({"_id": result.inserted_id})
    saved["id"] = str(saved.pop("_id"))
    return saved

@app.get("/reports/activity-logs")
def list_activity_logs():
    rows = []
    for item in db["activity_logs"].find().sort("_id", -1).limit(500):
        item["id"] = str(item.pop("_id"))
        rows.append(item)
    return rows
