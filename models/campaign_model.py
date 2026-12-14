from datetime import datetime
import json
from typing import List, Optional, Tuple

from sqlalchemy import DateTime, Float, String, Text, and_, not_, or_
from sqlalchemy.orm import Mapped, mapped_column

from models.base_model import db


class Campaign(db.Model):
    id: Mapped[int] = mapped_column(primary_key=True)
    start: Mapped[datetime] = mapped_column(DateTime)
    end: Mapped[datetime] = mapped_column(DateTime, nullable=True)
    name: Mapped[str] = mapped_column(String, nullable=True)
    author: Mapped[str] = mapped_column(String, nullable=True)
    description: Mapped[str] = mapped_column(String, nullable=True)
    mode: Mapped[str] = mapped_column(String, nullable=True, default="mobile")
    location_label: Mapped[str] = mapped_column(String, nullable=True)
    fixed_lat: Mapped[float] = mapped_column(Float, nullable=True)
    fixed_lon: Mapped[float] = mapped_column(Float, nullable=True)
    paused_intervals: Mapped[Optional[str]] = mapped_column(Text, nullable=True)

    def get_paused_intervals(self) -> List[Tuple[datetime, Optional[datetime]]]:
        if not self.paused_intervals:
            return []
        try:
            raw = json.loads(self.paused_intervals)
        except (ValueError, TypeError):
            return []
        out: List[Tuple[datetime, Optional[datetime]]] = []
        if not isinstance(raw, list):
            return out
        for item in raw:
            if not isinstance(item, dict) or not item.get("start"):
                continue
            try:
                p_start = datetime.fromisoformat(item["start"])
                p_end = datetime.fromisoformat(item["end"]) if item.get("end") else None
                out.append((p_start, p_end))
            except (ValueError, TypeError):
                continue
        return out

    def set_paused_intervals(self, intervals: List[Tuple[datetime, Optional[datetime]]]) -> None:
        if not intervals:
            self.paused_intervals = None
            return
        self.paused_intervals = json.dumps([
            {"start": s.isoformat(), "end": e.isoformat() if e else None}
            for s, e in intervals
        ])

    def is_paused(self) -> bool:
        if self.end is not None:
            return False
        intervals = self.get_paused_intervals()
        return bool(intervals and intervals[-1][1] is None)

    def pause(self, at: datetime) -> bool:
        if self.end is not None or self.is_paused():
            return False
        intervals = self.get_paused_intervals()
        intervals.append((at, None))
        self.set_paused_intervals(intervals)
        return True

    def resume(self, at: datetime) -> bool:
        if self.end is not None or not self.is_paused():
            return False
        intervals = self.get_paused_intervals()
        p_start, _ = intervals[-1]
        intervals[-1] = (p_start, max(at, p_start))
        self.set_paused_intervals(intervals)
        return True

    def close_open_pause(self, at: datetime) -> None:
        intervals = self.get_paused_intervals()
        if intervals and intervals[-1][1] is None:
            p_start, _ = intervals[-1]
            intervals[-1] = (p_start, max(at, p_start))
            self.set_paused_intervals(intervals)

    def exclude_paused_clause(self, dt_col, now: Optional[datetime] = None):
        intervals = self.get_paused_intervals()
        if not intervals:
            return None
        fallback_end = self.end or now or datetime.now()
        clauses = []
        for p_start, p_end in intervals:
            eff_end = p_end or fallback_end
            if eff_end > p_start:
                clauses.append(and_(dt_col >= p_start, dt_col <= eff_end))
        if not clauses:
            return None
        return not_(or_(*clauses))

    def active_duration_seconds(self, now: Optional[datetime] = None) -> int:
        eff_end = self.end or now or datetime.now()
        total = max(0.0, (eff_end - self.start).total_seconds())
        paused = 0.0
        for p_start, p_end in self.get_paused_intervals():
            s = max(self.start, p_start)
            e = min(eff_end, p_end or eff_end)
            if e > s:
                paused += (e - s).total_seconds()
        return max(0, int(total - paused))

    @staticmethod
    def create_from_json(json: dict) -> "Campaign":
        return Campaign(
                start=datetime.fromisoformat(json["start"]),
                end=datetime.fromisoformat(json["end"]),
                name=json["name"],
                author=json["author"],
                description=json["description"]
            )

    def serialize(self) -> dict:
        return {
            "datetime": str(self.datetime),
            "type": self.type,
            "concentration": self.concentration,
            "unit": self.unit
        }

    def __str__(self) -> str:
        return (f"Campaign("
                f"start={self.start}, "
                f"end={self.end}, "
                f"name={self.name}, "
                f"author={self.author}, "
                f"description={self.description})")
