from datetime import datetime

from sqlalchemy import DateTime, Float, Integer, String
from sqlalchemy.orm import Mapped, mapped_column

from models.base_model import db


class CampaignNote(db.Model):
    id: Mapped[int] = mapped_column(primary_key=True)
    campaign_id: Mapped[int] = mapped_column(Integer, index=True)
    datetime: Mapped[datetime] = mapped_column(DateTime, index=True)
    label: Mapped[str] = mapped_column(String)
    note: Mapped[str] = mapped_column(String, nullable=True)
    latitude: Mapped[float] = mapped_column(Float)
    longitude: Mapped[float] = mapped_column(Float)

    def serialize(self) -> dict:
        return {
            "id": self.id,
            "campaign_id": self.campaign_id,
            "datetime": self.datetime.isoformat(),
            "label": self.label,
            "note": self.note or "",
            "latitude": self.latitude,
            "longitude": self.longitude,
        }
