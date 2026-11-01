"""One team's completed match, already accepted as knowable history."""

from dataclasses import dataclass
from datetime import datetime


@dataclass(frozen=True)
class TeamMatchView:
    match_id: str
    competition_id: str
    season_id: str
    kickoff_time: datetime
    is_home: bool
    goals_scored: int
    goals_conceded: int
    shots: int | None = None
    shots_on_target: int | None = None
    corners: int | None = None
    xg: float | None = None
    xga: float | None = None

    @property
    def points(self) -> int:
        if self.goals_scored > self.goals_conceded:
            return 3
        if self.goals_scored == self.goals_conceded:
            return 1
        return 0

    @property
    def outcome(self) -> str:
        if self.goals_scored > self.goals_conceded:
            return "W"
        if self.goals_scored == self.goals_conceded:
            return "D"
        return "L"

    @property
    def goal_difference(self) -> int:
        return self.goals_scored - self.goals_conceded
