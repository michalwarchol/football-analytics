import pytest

from football_analytics_ml.cli.build_dataset import main


def test_pnpm_separator_is_ignored_for_help() -> None:
    with pytest.raises(SystemExit) as caught:
        main(["--", "--help"])
    assert caught.value.code == 0


def test_prospective_pnpm_separator_is_ignored_around_the_policy() -> None:
    from football_analytics_ml.cli.prospective import main as prospective_main

    with pytest.raises(SystemExit) as caught:
        prospective_main(["--", "coverage", "--", "--help"])
    assert caught.value.code == 0
