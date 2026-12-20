"""pytest plugin that streams per-test results to the verifier's pipe."""
import json
import os

FD = int(os.environ.get("COVENANT_EVIDENCE_FD", "3"))
TOKEN = os.environ.get("COVENANT_EVIDENCE_TOKEN", "")
COUNTS = {"total": 0, "passed": 0, "failed": 0, "skipped": 0}


def emit(event):
    try:
        os.write(FD, (json.dumps(dict(v=1, k=TOKEN, **event)) + "\n").encode())
    except Exception:
        pass


def pytest_runtest_logreport(report):
    if report.when == "call" or (report.when == "setup" and report.outcome == "skipped"):
        if report.outcome == "passed":
            status = "pass"
        elif report.outcome == "skipped":
            status = "skip"
        else:
            status = "fail"
        COUNTS["total"] += 1
        COUNTS["passed" if status == "pass" else "skipped" if status == "skip" else "failed"] += 1
        emit({"t": "case", "id": report.nodeid, "status": status, "ms": int(report.duration * 1000)})


def pytest_sessionfinish(session, exitstatus):
    emit({"t": "end", **COUNTS})
