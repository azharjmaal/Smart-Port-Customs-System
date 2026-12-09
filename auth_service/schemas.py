from pydantic import BaseModel, EmailStr
from typing import Literal, Optional


class UserModel(BaseModel):
    username: str
    email: EmailStr  # يمكنكِ استخدام str إذا لم يكن email-validator مثبتاً
    password: str
    department: str = "غير محدد"


RoleType = Literal[
    "Admin",
    "Inspector",
    "CustomsOfficer",
    "Port",
    "Accountant"
]
class RoleUpdateModel(BaseModel):
    role: RoleType

class AdminCreateUserModel(BaseModel):
    username: str
    email: EmailStr
    password: str
    role: Literal[
        "Admin",
        "Inspector",
        "CustomsOfficer",
        "Port",
        "Accountant"
    ]
    department: str = "غير محدد"


class AdminUpdateUserModel(BaseModel):
    username: str
    email: EmailStr
    role: RoleType
    is_active: bool = True
