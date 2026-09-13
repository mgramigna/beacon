"""Application-boundary tests runnable with stock host Python."""

import hashlib
import sys
import unittest
from pathlib import Path

DEVICE_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DEVICE_DIR))

from beacon_app import HEIGHT, WIDTH, Controller  # noqa: E402


class StartingFrameTest(unittest.TestCase):
    def test_complete_starting_frame(self):
        frame, action = Controller().step(123456)

        self.assertIsNone(action)
        self.assertEqual(len(frame), WIDTH * HEIGHT)
        self.assertEqual(set(frame), {0, 1})
        self.assertEqual(
            hashlib.sha256(frame).hexdigest(),
            "1bece360d35b6ade85fa6a688b428af64afdc437e7c198612b675f03fec279bc",
        )

    def test_starting_frame_does_not_depend_on_time(self):
        first, _ = Controller().step(0)
        later, _ = Controller().step(0xFFFFFFFF)
        self.assertEqual(first, later)


if __name__ == "__main__":
    unittest.main()
