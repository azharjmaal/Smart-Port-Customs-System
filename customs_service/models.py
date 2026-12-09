from datetime import datetime, timezone
from typing import Literal, Optional
from pydantic import BaseModel, Field
from sqlalchemy import Column, Integer ,String, Float, DateTime, ForeignKey
from sqlalchemy.orm import relationship
from database import Base

class CustomsCreateModel(BaseModel):
    shipment_ref: str
    goods_type: str
    goods_value: float = Field(..., gt=0)
    shipping_cost: float = Field(0.0, ge=0)
    insurance_cost: float = Field(0.0, ge=0)
    duty_rate: float = Field(..., ge=0, le=1)


class AssessmentUpdateModel(BaseModel):
     assessment_status: Literal["Approved", "Rejected", "Pending Review"]
     reviewer_notes: Optional[str] = None

class Declaration(Base):
      __tablename__ = "declarations"
      id = Column(Integer, primary_key=True, index=True)
      shipment_ref = Column(String, index=True, nullable=False)
      goods_type = Column(String, nullable=False)
      port_type = Column(String, nullable=False, default="Land")  # Land / Sea / Air
      status = Column(String, nullable=False, default="Pending")   # Pending / Cleared / ...
      calculated_duty = Column(Float, nullable=False, default=0.0)
      created_at = Column(DateTime(timezone=True), default=lambda: datetime.now(timezone.utc), nullable=False)

class ExitPermit(Base):
     __tablename__ = "exit_permits"
     id = Column(Integer, primary_key=True, index=True)
     permit_number = Column(String, unique=True, index=True, nullable=False)
     declaration_id = Column(Integer, ForeignKey("declarations.id"), unique=True, nullable=False)
     port_type = Column(String, nullable=False)  # Land / Sea / Air
     duty_amount = Column(Float, nullable=False, default=0.0)
     status = Column(String, nullable=False, default="Issued")  # Issued / Used / Revoked
     issued_by = Column(String, nullable=False)
     issued_at = Column(DateTime(timezone=True), default=lambda: datetime.now(timezone.utc), nullable=False)
    # إذا كان لديكِ علاقة في Declaration يمكنكِ إضافتها هناك أيضاً
     declaration = relationship("Declaration", backref="exit_permit")