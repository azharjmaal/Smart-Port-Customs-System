import getpass
from passlib.context import CryptContext

pwd_context = CryptContext(schemes=["bcrypt"], deprecated="auto")

stored_hash = input("Paste hash from Neon: ").strip()
password = getpass.getpass("Enter your new admin password: ")

try:
    print("Password matches:", pwd_context.verify(password, stored_hash))
except Exception as e:
    print("Verification error:", type(e).__name__)