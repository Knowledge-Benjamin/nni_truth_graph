from datetime import datetime, timezone
import math
from typing import Any, Optional


class EpistemicTrustScorer:
    """Calculates bounded evidence confidence from extraction and source evidence."""

    def __init__(self, **kwargs):
        self.alpha_weight = kwargs.get("alpha_weight", 0.4)
        self.beta_weight = kwargs.get("beta_weight", 0.6)
        self.gamma_corrob_factor = kwargs.get("gamma_corrob_factor", 0.1)
        self.gamma_contra_factor = kwargs.get("gamma_contra_factor", 0.15)
        self.max_corrob_bonus = kwargs.get("max_corrob_bonus", 0.3)
        self.delta_decay_rate = kwargs.get("delta_decay_rate", 0.01)
        self.DEFAULT_TIER_TRUST = {
            1: 0.90,
            2: 0.70,
            3: 0.40,
        }

    @staticmethod
    def _unit_interval(value: Any, name: str) -> float:
        try:
            number = float(value)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"{name} must be a finite number from 0 to 1") from exc
        if not math.isfinite(number) or not 0.0 <= number <= 1.0:
            raise ValueError(f"{name} must be a finite number from 0 to 1")
        return number

    @staticmethod
    def _days(value: int) -> int:
        if isinstance(value, bool) or not isinstance(value, int) or value < 0:
            raise ValueError("days_since_extracted must be a non-negative integer")
        return value

    @staticmethod
    def _tier(value: Any) -> int:
        if isinstance(value, bool) or not isinstance(value, int) or value not in (1, 2, 3):
            raise ValueError("source_tier must be 1, 2, or 3")
        return value

    def source_tier_for_reliability(self, reliability: Optional[float]) -> int:
        if reliability is None:
            return 3
        trust = self._unit_interval(reliability, "historical_source_reliability")
        if trust >= 0.80:
            return 1
        if trust >= 0.50:
            return 2
        return 3

    def calculate_evidence_routing_score(
        self,
        extraction_confidence: Optional[float],
        source_tier: int,
        support_count: int = 0,
        contradiction_weights: Optional[list[float]] = None,
        days_since_extracted: int = 0,
        historical_source_reliability: Optional[float] = None,
        corroboration_records: Optional[list[dict]] = None,
    ) -> float:
        """Return an uncalibrated evidence/routing heuristic in [0, 1]."""

        alpha_ext = 0.5 if extraction_confidence is None else self._unit_interval(
            extraction_confidence, "extraction_confidence"
        )
        tier = self._tier(source_tier)
        beta_src = (
            self.DEFAULT_TIER_TRUST[tier]
            if historical_source_reliability is None
            else self._unit_interval(
                historical_source_reliability, "historical_source_reliability"
            )
        )
        if isinstance(support_count, bool) or not isinstance(support_count, int) or support_count < 0:
            raise ValueError("support_count must be a non-negative integer")
        age_days = self._days(days_since_extracted)

        contradictions = contradiction_weights or []
        contradiction_penalty = sum(
            self._unit_interval(weight, "contradiction weight")
            for weight in contradictions
        ) * self.gamma_contra_factor

        unique_sources: dict[str, tuple[float, int, Optional[datetime]]] = {}
        latest_support_days: Optional[int] = None
        now = datetime.now(timezone.utc)
        for index, record in enumerate(corroboration_records or []):
            if not isinstance(record, dict):
                raise ValueError("each corroboration record must be an object")

            record_tier = self._tier(record.get("source_tier", 3))
            raw_trust = record.get("source_trust")
            source_trust = (
                self.DEFAULT_TIER_TRUST[record_tier]
                if raw_trust is None
                else self._unit_interval(raw_trust, "corroboration source_trust")
            )
            source_key = record.get("source_key")
            source_id = (
                source_key
                or record.get("source_id")
                or record.get("source_url")
                or record.get("raw_article_id")
                or f"record:{index}"
            )
            timestamp = record.get("timestamp")
            if isinstance(timestamp, str):
                try:
                    timestamp = datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
                except ValueError as exc:
                    raise ValueError("corroboration timestamp must be ISO-8601") from exc
            if timestamp is not None and not isinstance(timestamp, datetime):
                raise ValueError("corroboration timestamp must be a datetime or ISO-8601 string")
            if timestamp is not None:
                if timestamp.tzinfo is None:
                    timestamp = timestamp.replace(tzinfo=timezone.utc)
                support_age = (now - timestamp.astimezone(timezone.utc)).days
                if support_age >= 0:
                    latest_support_days = (
                        support_age if latest_support_days is None
                        else min(latest_support_days, support_age)
                    )

            key = (
                str(source_key).strip().casefold()
                if source_key is not None
                else str(source_id)
            )
            existing = unique_sources.get(key)
            if existing is None or source_trust > existing[0]:
                unique_sources[key] = (source_trust, record_tier, timestamp)

        effective_support_count = max(support_count, len(unique_sources))
        corroboration_bonus = 0.0
        if unique_sources:
            untracked_support = max(0, support_count - len(unique_sources))
            average_trust = (
                sum(item[0] for item in unique_sources.values())
                + untracked_support * self.DEFAULT_TIER_TRUST[2]
            ) / effective_support_count
            corroboration_bonus = min(
                self.max_corrob_bonus,
                math.log10(effective_support_count + 1)
                * self.gamma_corrob_factor
                * (average_trust / self.DEFAULT_TIER_TRUST[2]),
            )
        elif support_count:
            corroboration_bonus = min(
                self.max_corrob_bonus,
                math.log10(support_count + 1) * self.gamma_corrob_factor,
            )

        if latest_support_days is not None:
            age_days = min(age_days, latest_support_days)
        decay = 0.0
        if age_days > 30:
            decay = min(0.2, ((age_days - 30) / 30.0) * self.delta_decay_rate)

        base_score = (
            alpha_ext * self.alpha_weight
            + beta_src * self.beta_weight
        )
        return max(
            0.0,
            min(1.0, base_score + corroboration_bonus - contradiction_penalty - decay),
        )

    def calculate_epistemic_score(
        self,
        extraction_confidence: Optional[float],
        source_tier: int,
        support_count: int = 0,
        contradiction_weights: Optional[list[float]] = None,
        days_since_extracted: int = 0,
        historical_source_reliability: Optional[float] = None,
        corroboration_records: Optional[list[dict]] = None,
        media_synthetic_prob: Optional[float] = None,
    ) -> float:
        """Compatibility alias for the uncalibrated evidence/routing heuristic."""
        del media_synthetic_prob
        return self.calculate_evidence_routing_score(
            extraction_confidence=extraction_confidence,
            source_tier=source_tier,
            support_count=support_count,
            contradiction_weights=contradiction_weights,
            days_since_extracted=days_since_extracted,
            historical_source_reliability=historical_source_reliability,
            corroboration_records=corroboration_records,
        )

    def determine_routing(self, epistemic_score: float) -> str:
        """Keep routing human-reviewed until held-out evaluation gates are met."""
        self._unit_interval(epistemic_score, "evidence_routing_score")
        return "HUMAN_REVIEW"
