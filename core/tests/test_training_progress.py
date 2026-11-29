"""Optimizer events drive progress and measured ETA; checkpoint saves do not."""
from types import SimpleNamespace

import pytest

from mymio_heart.train_worker import TrainingProgress, attach_optimizer_progress, report


def recording_tracker(total, moments, interval=0):
    messages = []
    def emit(message, progress, **details):
        messages.append({"message": message, "progress": progress, **details})
    ticks = iter(moments)
    return TrainingProgress(total, emit=emit, clock=lambda: next(ticks), interval=interval), messages


def test_eta_stays_unknown_until_two_real_update_intervals():
    tracker, messages = recording_tracker(10, [100, 102, 104, 107])
    for _ in range(4):
        tracker.update()
    assert [message["eta_seconds"] for message in messages] == [None, None, 14, 14]
    assert [message["completed_updates"] for message in messages] == [1, 2, 3, 4]
    assert messages[0]["progress"] > 2
    assert messages[-1]["total_updates"] == 10


def test_startup_time_is_not_invented_into_training_eta():
    tracker, messages = recording_tracker(5, [10000, 10001, 10002])
    tracker.update(); tracker.update(); tracker.update()
    assert messages[-1]["eta_seconds"] == 2


def test_reports_throttle_while_counting_every_update_and_emit_final():
    tracker, messages = recording_tracker(4, [0, 0.1, 0.2, 0.3], interval=1)
    for _ in range(4):
        tracker.update()
    assert tracker.completed_updates == 4
    assert [message["completed_updates"] for message in messages] == [1, 4]
    assert messages[-1]["progress"] == 98
    # Checkpoint saving has not completed, so its remaining time is unknown.
    assert messages[-1]["eta_seconds"] is None
    assert messages[-1]["phase"] == "saving"


def test_optimizer_hook_counts_real_steps_and_synchronizes_before_timing():
    order = []
    class Optimizer:
        def register_step_post_hook(self, hook):
            self.hook = hook
            return SimpleNamespace(remove=lambda: order.append("removed"))
        def step(self):
            order.append("step")
            self.hook(self, (), {})
    optimizer = Optimizer()
    trainer = SimpleNamespace(optimizer=SimpleNamespace(optimizer=optimizer))
    tracker = SimpleNamespace(update=lambda: order.append("report"))
    handle = attach_optimizer_progress(trainer, tracker, synchronize=lambda: order.append("synchronize"))
    assert order == []
    optimizer.step()
    handle.remove()
    assert order == ["step", "synchronize", "report", "removed"]


def test_unsupported_optimizer_never_fakes_checkpoint_progress():
    with pytest.raises(RuntimeError, match="cannot report"):
        attach_optimizer_progress(SimpleNamespace(optimizer=object()), SimpleNamespace())


def test_actual_torch_optimizer_counts_completed_updates_and_hook_removes():
    torch = pytest.importorskip("torch")
    parameter = torch.nn.Parameter(torch.tensor([1.0]))
    optimizer = torch.optim.AdamW([parameter], lr=0.01)
    tracker, messages = recording_tracker(2, [1, 2])
    handle = attach_optimizer_progress(SimpleNamespace(optimizer=SimpleNamespace(optimizer=optimizer)), tracker)
    optimizer.zero_grad()
    assert tracker.completed_updates == 0
    parameter.square().sum().backward()
    optimizer.step()
    assert tracker.completed_updates == 1
    assert messages[-1]["completed_updates"] == 1
    handle.remove()
    optimizer.step()
    assert tracker.completed_updates == 1


def test_json_report_starts_a_new_line_after_partial_tqdm_output(capsys):
    print("\rEpoch 1/10: partial terminal progress", end="")
    report("Training update completed.", 12, eta_seconds=None)
    lines = capsys.readouterr().out.split("\n")
    assert lines[1].startswith("MYMIO_PROGRESS ")
