import logging
import os
import shutil
import sys
import tempfile
import threading
import unittest
from unittest import mock

import helpers  # noqa: F401 - puts the package on sys.path
from savesama_server import logs


class RedactTest(unittest.TestCase):
    def test_secrets_tokens_and_signed_urls(self):
        logs.add_secret("PAIRTOKEN1234567890")
        out = logs.redact(
            "Bearer PAIRTOKEN1234567890 lsd=AVq1x \"token\":\"abc\" X-CSRFToken: zz9 "
            "https://scontent.cdninstagram.com/v/a.jpg?oh=1&oe=2 "
            "https://www.instagram.com/reel/AbC/?igsh=xyz&img_index=2 https://youtu.be/abc?si=qq")
        self.assertNotIn("PAIRTOKEN", out)
        for gone in ("AVq1x", "abc\"", "zz9", "oh=1", "igsh", "si=qq"):
            self.assertNotIn(gone, out)
        self.assertIn("https://scontent.cdninstagram.com/v/a.jpg?[signed]", out)
        self.assertIn("https://www.instagram.com/reel/AbC/?img_index=2", out)

    def test_trace_ids_nest(self):
        with logs.traced("r") as outer:
            with logs.traced("r") as inner:
                self.assertEqual(inner, outer)
            with logs.traced("j", "1234abcd") as job:
                self.assertEqual(job, "j1234abcd")
            self.assertEqual(logs.trace.get(), outer)
        self.assertEqual(logs.trace.get(), "-")


class BundleTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)

    def write(self, name, text):
        with open(os.path.join(self.dir, name), "w", encoding="utf-8") as fh:
            fh.write(text)

    def test_oldest_first_with_header(self):
        self.write("server.log.2", "one\n")
        self.write("server.log.1", "two\n")
        self.write("server.log", "three https://x.fbcdn.net/a.mp4?sig=1\n")
        out = logs.bundle(self.dir, "Box")
        self.assertIn("server: savesama", out.splitlines()[2])
        body = out.split("#" * 40 + "\n", 1)[1]
        self.assertEqual(body, "one\ntwo\nthree https://x.fbcdn.net/a.mp4?[signed]\n")

    def test_budget_keeps_newest_whole_lines(self):
        self.write("server.log.1", "old line\n" * 50)
        self.write("server.log", "new\n")
        with mock.patch.object(logs, "BUNDLE_BYTES", 40):
            body = logs.bundle(self.dir).split("#" * 40 + "\n", 1)[1]
        self.assertTrue(body.endswith("new\n"))
        self.assertTrue(all(line in ("old line", "new") for line in body.splitlines()))

    def test_file_lines_are_utc_iso_and_traced(self):
        root = logging.getLogger()
        saved = root.handlers[:], root.level
        disabled = logging.root.manager.disable
        self.addCleanup(setattr, sys, "excepthook", sys.excepthook)
        self.addCleanup(setattr, threading, "excepthook", threading.excepthook)
        logging.disable(logging.NOTSET)
        try:
            root.handlers = []
            logs.setup(self.dir, verbose=False)
            with logs.traced("r", "abc"):
                logging.getLogger("savesama.test").debug("hello %s", "https://a.cdninstagram.com/x?oe=1")
            for h in root.handlers:
                h.flush()
        finally:
            for h in root.handlers:
                h.close()
            root.handlers, _ = saved
            root.setLevel(saved[1])
            logging.disable(disabled)
        with open(os.path.join(self.dir, "server.log"), encoding="utf-8") as fh:
            line = fh.read().strip()
        self.assertRegex(line, r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z DEBUG savesama.test \[rabc\] "
                               r"hello https://a\.cdninstagram\.com/x\?\[signed\]$")
