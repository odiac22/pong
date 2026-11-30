"""Timestamp-faithful output timeline (shared-path-20261130): rate and origin choices.

The frame-accurate behaviour (holds, seeks, HLS origin, stale output detection) is
covered by scripts/shared-path/stamp_harness.py --assert-correct, which runs the real
session pipeline on numbered generated frames.
"""
import os
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
if not (HERE / "pong_three_x.py").exists():  # worktree overlay: siblings live in the main checkout
    sys.path.insert(1, os.environ.get("PONG_SWAP_LIVE", r"F:\CodexProjects\pong\Pong Swap"))

import pong_swap_engine as pe  # noqa: E402


class Container:
    def __init__(self, name, start_time):
        self.format = type("Format", (), {"name": name})()
        self.start_time = start_time


class TimelineFaithfulTests(unittest.TestCase):
    def setUp(self):
        self._flag = os.environ.pop("PONG_TIMELINE_FAITHFUL", None)

    def tearDown(self):
        os.environ.pop("PONG_TIMELINE_FAITHFUL", None)
        if self._flag is not None:
            os.environ["PONG_TIMELINE_FAITHFUL"] = self._flag

    def test_sources_that_skip_slots_use_their_nominal_cadence(self):
        self.assertEqual(pe._nominal_source_fps(28.57, 30), 30.0)
        self.assertEqual(pe._nominal_source_fps(29.727, 30), 30.0)

    def test_constant_rate_and_unrelated_base_rates_keep_the_average(self):
        self.assertAlmostEqual(pe._nominal_source_fps(30, 30), 30.0)
        self.assertAlmostEqual(pe._nominal_source_fps(29.97, 29.97), 29.97)
        self.assertAlmostEqual(pe._nominal_source_fps(24.3, 90000), 24.3)
        self.assertAlmostEqual(pe._nominal_source_fps(20, 30), 20.0)
        self.assertAlmostEqual(pe._nominal_source_fps(None, 25), 25.0)
        self.assertAlmostEqual(pe._nominal_source_fps(None, None), 30.0)

    def test_origin_applies_only_to_containers_players_rebase(self):
        self.assertAlmostEqual(pe._timeline_origin_seconds(Container("hls", 1_400_000)), 1.4)
        self.assertAlmostEqual(pe._timeline_origin_seconds(Container("mpegts", 10_000_000)), 10.0)
        self.assertEqual(pe._timeline_origin_seconds(Container("mov,mp4,m4a,3gp,3g2,mj2", 33_000)), 0.0)
        self.assertEqual(pe._timeline_origin_seconds(Container("hls", None)), 0.0)
        self.assertEqual(pe._timeline_origin_seconds(Container("hls", -5)), 0.0)

    def test_rollback_flag_restores_prior_choices(self):
        os.environ["PONG_TIMELINE_FAITHFUL"] = "0"
        self.assertAlmostEqual(pe._nominal_source_fps(28.57, 30), 28.57)
        self.assertEqual(pe._timeline_origin_seconds(Container("hls", 1_400_000)), 0.0)


if __name__ == "__main__":
    unittest.main()
