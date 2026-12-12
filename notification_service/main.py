import os, smtplib
from email.message import EmailMessage
from datetime import datetime, timezone
from typing import List, Optional
from urllib.parse import unquote
from fastapi import FastAPI, HTTPException, status, Header
from pydantic import BaseModel
from database import notifications_collection

app = FastAPI(title="Port Notification Service")

class NotificationModel(BaseModel):
    recipient: str
    message: str
    subject: Optional[str] = None
    channel: str = "System"
    status: str = "Pending"
    manifest_id: Optional[str] = None
    recipient_username: Optional[str] = None
    recipient_department: Optional[str] = None

class NotificationRead(BaseModel):
    is_read: bool = True

def send_email(recipient: str, subject: str, body: str) -> None:
    host = os.getenv("SMTP_HOST")
    port = int(os.getenv("SMTP_PORT", "587"))
    username = os.getenv("SMTP_USERNAME")
    password = os.getenv("SMTP_PASSWORD")
    sender = os.getenv("SMTP_FROM", username or "")
    if not all([host, username, password, sender]):
        raise RuntimeError("SMTP is not configured. Set SMTP_HOST, SMTP_USERNAME, SMTP_PASSWORD and SMTP_FROM.")
    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = sender
    msg["To"] = recipient
    msg.set_content(body)
    with smtplib.SMTP(host, port, timeout=15) as server:
        server.starttls()
        server.login(username, password)
        server.send_message(msg)

def notification_helper(item) -> dict:
    return {"id": str(item["_id"]), "recipient": item.get("recipient"), "recipient_username": item.get("recipient_username"),
            "recipient_department": item.get("recipient_department"), "sender": unquote(item.get("created_by") or ""),
            "sender_department": unquote(item.get("sender_department") or ""), "subject": item.get("subject"),
            "message": item.get("message"), "channel": item.get("channel"), "status": item.get("status"),
            "is_read": bool(item.get("is_read", False)), "created_at": item.get("created_at"), "manifest_id": item.get("manifest_id")}

@app.get("/")
def notification_root():
    return {"message": "Port Notification Service is running"}

@app.post("/notifications/", status_code=status.HTTP_201_CREATED)
def create_notification(notification: NotificationModel, x_user_name: Optional[str] = Header(default=None), x_user_department: Optional[str] = Header(default=None)):
    x_user_name = unquote(x_user_name) if x_user_name else None
    x_user_department = unquote(x_user_department) if x_user_department else None
    channel = notification.channel.strip().lower()
    if channel == "sms":
        raise HTTPException(status_code=400, detail="SMS delivery is disabled. Use System or Email.")
    if channel not in {"system", "email"}:
        raise HTTPException(status_code=400, detail="Unsupported notification channel")
    doc = notification.model_dump()
    doc.update({"channel": "Email" if channel == "email" else "System", "status": "Created", "is_read": False,
                "created_at": datetime.now(timezone.utc).isoformat(), "created_by": x_user_name or "unknown",
                "sender_department": x_user_department or "غير محدد", "subject": notification.subject or "رسالة من نظام الموانئ والجمارك"})
    if channel == "email":
        try:
            send_email(doc["recipient"], doc["subject"], doc["message"])
            doc["status"] = "Sent"
        except Exception as exc:
            doc["status"] = "Failed"
            doc["delivery_error"] = str(exc)[:500]
    else:
        doc["status"] = "Stored"
    result = notifications_collection.insert_one(doc)
    saved = notifications_collection.find_one({"_id": result.inserted_id})
    return {"message": "Notification recorded", "data": notification_helper(saved), "delivery_error": saved.get("delivery_error")}

@app.post("/notifications/internal/department", status_code=201)
def notify_department(payload: dict, x_service_key: Optional[str] = Header(default=None)):
    expected = os.getenv("INTERNAL_SERVICE_TOKEN", "super-secret-internal-key-123")
    if x_service_key != expected:
        raise HTTPException(403, "Internal service authorization required")
    department = str(payload.get("department") or "").strip()
    shipment_number = str(payload.get("shipment_number") or "").strip()
    if not department or not shipment_number:
        raise HTTPException(422, "Department and shipment number are required")
    doc = {"recipient": f"department:{department}", "recipient_username": None, "recipient_department": department,
           "subject": payload.get("subject") or "إشعار مالي", "message": payload.get("message") or f"اكتمل سداد الشحنة {shipment_number}",
           "channel": "System", "status": "Stored", "is_read": False, "created_by": "نظام الحسابات",
           "sender_department": "إدارة الحسابات", "manifest_id": payload.get("manifest_id"),
           "shipment_number": shipment_number, "created_at": datetime.now(timezone.utc).isoformat()}
    result = notifications_collection.insert_one(doc)
    return {"message":"Department notification stored", "data":notification_helper(notifications_collection.find_one({"_id":result.inserted_id}))}

@app.get("/notifications/", response_model=List[dict])
def get_all_notifications(x_user_name: Optional[str] = Header(default=None), x_user_department: Optional[str] = Header(default=None)):
    x_user_name = unquote(x_user_name) if x_user_name else None
    x_user_department = unquote(x_user_department) if x_user_department else None
    clauses = []
    if x_user_name: clauses.extend([{"recipient_username": x_user_name}, {"recipient": x_user_name}])
    if x_user_department: clauses.append({"recipient_department": x_user_department})
    query = {"$or": clauses} if clauses else {}
    return [notification_helper(item) for item in notifications_collection.find(query).sort("created_at", -1).limit(500)]

@app.get("/notifications/by-manifest/{manifest_id}")
def notifications_by_manifest(manifest_id: str, x_user_name: Optional[str] = Header(default=None)):
    x_user_name = unquote(x_user_name) if x_user_name else None
    query = {"manifest_id": manifest_id}
    if x_user_name: query["$or"] = [{"recipient_username": x_user_name}, {"recipient": x_user_name}]
    return [notification_helper(item) for item in notifications_collection.find(query).sort("created_at", -1)]

@app.get("/notifications/unread-count")
def unread_count(x_user_name: Optional[str] = Header(default=None)):
    x_user_name = unquote(x_user_name) if x_user_name else None
    query = {"is_read": {"$ne": True}}
    if x_user_name: query["$or"] = [{"recipient_username": x_user_name}, {"recipient": x_user_name}]
    return {"count": notifications_collection.count_documents(query)}

@app.patch("/notifications/{notification_id}/read")
def mark_notification_read(notification_id: str, payload: NotificationRead, x_user_name: Optional[str] = Header(default=None)):
    from bson import ObjectId
    from bson.errors import InvalidId
    try: oid = ObjectId(notification_id)
    except InvalidId: raise HTTPException(400, "Invalid notification ID")
    x_user_name = unquote(x_user_name) if x_user_name else None
    ownership = {"_id": oid}
    if x_user_name: ownership["$or"] = [{"recipient_username": x_user_name}, {"recipient": x_user_name}]
    result = notifications_collection.update_one(ownership, {"$set": {"is_read": payload.is_read, "read_at": datetime.now(timezone.utc).isoformat() if payload.is_read else None}})
    if not result.matched_count: raise HTTPException(404, "Notification not found")
    return notification_helper(notifications_collection.find_one({"_id": oid}))
