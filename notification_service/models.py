from sqlalchemy import Column, Integer, String, DateTime
from database import Base
import datetime

class Notification(Base):
    __tablename__ = "notifications"

    id = Column(Integer, primary_key=True, index=True)
    recipient = Column(String, index=True)  # مثل اسم المستورد أو الجهة
    message = Column(String)
    status = Column(String, default="Sent")  # مثل: Sent, Pending
    created_at = Column(DateTime, default=datetime.datetime.utcnow)