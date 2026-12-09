from typing import Optional
from pydantic import BaseModel, ConfigDict

class InspectionModel(BaseModel):
    cargo_id: str
    inspector_name: str = "Unassigned"
    status: Optional[str] = "Pending"
    notes: Optional[str] = None
    manifest_id: Optional[str] = None
    inspection_date: Optional[str] = None
    inspection_type: Optional[str] = None
    certificate_number: Optional[str] = None
