from sqlalchemy import Column, Float, Integer, String, Boolean, ForeignKey, DateTime
from database import Base

class Cargo(Base):
    """Manifest-level record: one row per voyage/manifest."""
    __tablename__ = "cargo"
    id = Column(Integer, primary_key=True, index=True)
    tracking_number = Column(String, unique=True, index=True, nullable=False)
    vessel = Column(String, nullable=True)
    voyage = Column(String, nullable=True)
    agent = Column(String, nullable=True)
    eta = Column(String, nullable=True)
    origin_port = Column(String, nullable=True)
    destination = Column(String, nullable=True)
    reception_port = Column(String, nullable=True)
    shipping_date = Column(String, nullable=True)
    submitted_at = Column(String, nullable=True)
    status = Column(String, nullable=False, default="Pending")


class Shipment(Base):
    __tablename__ = "shipments"
    id = Column(Integer, primary_key=True, index=True)
    shipment_number = Column(String, unique=True, index=True, nullable=False)
    manifest_id = Column(String, ForeignKey("cargo.tracking_number", ondelete="CASCADE"), index=True, nullable=False)
    goods_description = Column(String, nullable=False)
    shipper = Column(String, nullable=True)
    consignee = Column(String, nullable=True)
    containers = Column(Integer, nullable=True)
    commodity = Column(String, nullable=True)
    goods_type = Column(String, nullable=True)
    goods_category = Column(String, nullable=True)
    goods_item = Column(String, nullable=True)
    goods_specifications = Column(String, nullable=True)
    hs_code = Column(String, nullable=True)
    hs_code_status = Column(String, nullable=False, default="NeedsReview")
    hs_code_source = Column(String, nullable=True)
    hs_code_approved_by = Column(String, nullable=True)
    hs_code_approved_at = Column(String, nullable=True)
    quantity = Column(Integer, nullable=False, default=1)
    quantity_unit = Column(String, nullable=False, default="عدد")
    weight = Column(Float, nullable=True)
    weight_unit = Column(String, nullable=True, default="كجم")
    goods_value = Column(Float, nullable=True)
    currency = Column(String, nullable=False, default="USD")
    port_fees_amount = Column(Float, nullable=True)
    port_fees_currency = Column(String, nullable=True)
    port_fees_paid = Column(Boolean, nullable=False, default=False)
    status = Column(String, nullable=False, default="Pending")
    final_release_number = Column(String, unique=True, nullable=True)
    final_released_at = Column(String, nullable=True)
    final_released_by = Column(String, nullable=True)
    exit_permit_number = Column(String, nullable=True)
    gate_out_at = Column(String, nullable=True)
    gate_out_by = Column(String, nullable=True)
    assigned_broker_user_id = Column(Integer, nullable=True, index=True)
    assigned_broker_username = Column(String, nullable=True)
    created_at = Column(String, nullable=True)


class BrokerAssignmentLog(Base):
    __tablename__ = "broker_assignment_logs"
    id = Column(Integer, primary_key=True, index=True)
    shipment_number = Column(String, index=True, nullable=False)
    previous_broker_user_id = Column(Integer, nullable=True)
    previous_broker_username = Column(String, nullable=True)
    new_broker_user_id = Column(Integer, nullable=False)
    new_broker_username = Column(String, nullable=False)
    reason = Column(String, nullable=False)
    changed_by_user_id = Column(String, nullable=False)
    changed_by_username = Column(String, nullable=False)
    changed_at = Column(String, nullable=False)
