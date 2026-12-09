from sqlalchemy import Column, Integer, String, Float, DateTime
from database import Base
import datetime

class PortReport(Base):
    __tablename__ = "port_reports"

    id = Column(Integer, primary_key=True, index=True)
    report_title = Column(String)
    total_cargo_processed = Column(Integer)
    total_revenue_collected = Column(Float)
    generated_at = Column(DateTime, default=datetime.datetime.utcnow)