import pytest

from football_analytics_ml.cli.build_dataset import main


def test_pnpm_separator_is_ignored_for_help() -> None:
    with pytest.raises(SystemExit) as caught:
        main(["--", "--help"])
    assert caught.value.code == 0
