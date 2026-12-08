import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "all-inference"))

from classifier_results import find_class_index, status_for_scores


def test_unknown_classifier_labels_do_not_guess_a_fake_class():
    assert find_class_index({0: "class zero", 1: "class one"}, ("fake", "synthetic")) is None


def test_classifier_targets_are_resolved_by_label_not_position():
    assert find_class_index({0: "real", 1: "AI generated"}, ("ai-generated", "synthetic")) == 1
    assert find_class_index({0: "fake", 1: "real"}, ("fake", "forgery")) == 0


def test_classifier_status_distinguishes_partial_and_failed_scores():
    assert status_for_scores([0.71, 0.62]) == "available"
    assert status_for_scores([0.71, None]) == "partial"
    assert status_for_scores([None, None]) == "unavailable"
    assert status_for_scores([]) == "unavailable"
