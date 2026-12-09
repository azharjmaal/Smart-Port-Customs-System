from datetime import datetime
from pydantic import BaseModel


class ExitPermitResponse(BaseModel):
    id: int
    permit_number: str
    declaration_id: int
    port_type: str
    duty_amount: float
    status: str
    issued_by: str
    issued_at: datetime
    reported_to_reports_service: bool = False
    reports_synced:bool = False,

    class Config:
        from_attributes = True