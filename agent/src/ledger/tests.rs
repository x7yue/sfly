//! `Ledger` 的单元测试。

#![cfg(test)]

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use prost::Message as _;

use super::*;

fn assign(task_id: &str, attempt: u32, run_id: &str) -> AssignTask {
    AssignTask {
        task_id: task_id.into(),
        attempt,
        run_id: run_id.into(),
        ..Default::default()
    }
}

fn result(task_id: &str, attempt: u32) -> TaskResult {
    TaskResult {
        task_id: task_id.into(),
        attempt,
        ..Default::default()
    }
}

/// 清点出的任务，写成 (任务 ID, 尝试, 执行器是否已启动)。
fn listed(tasks: Vec<RunningTask>) -> Vec<(String, u32, bool)> {
    tasks
        .into_iter()
        .map(|t| (t.task_id, t.attempt, t.started))
        .collect()
}

/// 手上的任务（[`Ledger::held`]）。
fn held(ledger: &Ledger) -> Vec<(String, u32, bool)> {
    listed(ledger.held())
}

fn entry(task_id: &str, attempt: u32, started: bool) -> (String, u32, bool) {
    (task_id.to_string(), attempt, started)
}

/// 收下并启动。
fn start(ledger: &Ledger, task_id: &str, attempt: u32, run_id: &str) {
    ledger.accept(&assign(task_id, attempt, run_id)).unwrap();
    ledger.started(task_id, attempt);
}

/// 下一个发出的结果是哪个（任务 ID, 尝试）；没有可发的结果时测试失败，不会卡住。
async fn sent(ledger: &Ledger) -> (String, u32) {
    let result = tokio::time::timeout(Duration::from_secs(5), ledger.next_result())
        .await
        .expect("no result to send");
    (result.task_id, result.attempt)
}

#[test]
fn an_accepted_task_is_held_until_its_executor_starts() {
    let ledger = Ledger::default();
    ledger.accept(&assign("a", 1, "run")).unwrap();
    assert_eq!(held(&ledger), [entry("a", 1, false)]);
    ledger.started("a", 1);
    assert_eq!(held(&ledger), [entry("a", 1, true)]);
}

#[test]
fn an_attempt_that_is_already_held_is_not_accepted_again() {
    let ledger = Ledger::default();
    start(&ledger, "a", 1, "run");
    assert!(ledger.accept(&assign("a", 1, "run")).is_none());
    assert_eq!(held(&ledger), [entry("a", 1, true)]);
}

/// #132：重连时清点已安装的包很慢，任务恰好在 Hello 清点之前结束，Hello 不能漏报它
/// （控制面会立即以 agent_lost 判它失败）。
#[test]
fn hello_lists_a_task_that_finished_before_it_was_listed() {
    let ledger = Ledger::default();
    start(&ledger, "done", 1, "run");
    ledger.accept(&assign("installing", 1, "run")).unwrap();
    ledger.finish(result("done", 1));
    assert_eq!(
        listed(ledger.hello()),
        [entry("done", 1, true), entry("installing", 1, false)]
    );
}

/// 没启动就结束的任务在 Hello 里也报没启动过：断线期间交出的结果当作待 Ack，`started` 不因此变成 true。
#[test]
fn hello_reports_a_task_that_finished_without_starting_as_not_started() {
    let ledger = Ledger::default();
    ledger.accept(&assign("never-started", 1, "run")).unwrap();
    ledger.finish(result("never-started", 1));
    assert_eq!(listed(ledger.hello()), [entry("never-started", 1, false)]);
    assert_eq!(
        held(&ledger),
        [entry("never-started", 1, false)],
        "now waiting for its ack"
    );
}

/// 心跳也列出结果已交出、还没发出的任务：控制面不会因为它们恰好在这一刻交出结果而少续一次约。
#[test]
fn a_task_whose_result_is_handed_over_but_not_sent_is_still_held() {
    let ledger = Ledger::default();
    start(&ledger, "a", 1, "run");
    ledger.finish(result("a", 1));
    assert_eq!(held(&ledger), [entry("a", 1, true)]);
}

/// 执行器没启动就结束的任务（安装失败、开发版本没有加载等）：结果待发、待 Ack 两个阶段都报没启动过。
/// 控制面把心跳里 `started` 的任务从派发阶段改成 running、写上开始时间，没启动过的任务不能这样记。
/// 启动过的任务两个阶段都报启动过。
#[tokio::test]
async fn a_finished_task_reports_whether_its_executor_ever_started() {
    let ledger = Ledger::default();
    ledger.accept(&assign("never-started", 1, "run")).unwrap();
    start(&ledger, "started", 1, "run");
    let expected = [entry("never-started", 1, false), entry("started", 1, true)];

    ledger.finish(result("never-started", 1));
    ledger.finish(result("started", 1));
    assert_eq!(held(&ledger), expected, "results handed over, not sent");

    assert_eq!(sent(&ledger).await, ("never-started".into(), 1));
    assert_eq!(held(&ledger), expected, "first result sent, not acked");

    assert_eq!(sent(&ledger).await, ("started".into(), 1));
    assert_eq!(held(&ledger), expected, "both results sent, not acked");
}

/// #117：结果的 Ack 来得再快，任务也不会还当成在手上而漏写结束标记。
#[tokio::test]
async fn an_ack_right_after_the_result_is_sent_settles_the_task_and_its_run() {
    let ledger = Ledger::default();
    start(&ledger, "a", 1, "run");
    ledger.finish(result("a", 1));
    assert_eq!(sent(&ledger).await, ("a".into(), 1));
    let settled = ledger.ack("a", 1).expect("the task should settle");
    assert_eq!(settled.run_ended.as_deref(), Some("run"));
    assert!(ledger.held().is_empty());
}

/// #117：任务一边在别的线程结束，一边被立即 Ack，每个任务都恰好落定一次。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn every_task_acked_as_soon_as_it_finishes_settles() {
    const TASKS: usize = 500;
    let ledger = Arc::new(Ledger::default());
    for i in 0..TASKS {
        start(&ledger, &format!("task-{i}"), 1, &format!("run-{i}"));
    }
    for i in 0..TASKS {
        let ledger = ledger.clone();
        tokio::spawn(async move { ledger.finish(result(&format!("task-{i}"), 1)) });
    }
    let mut settled = 0;
    for _ in 0..TASKS {
        let (task_id, attempt) = sent(&ledger).await;
        if ledger.ack(&task_id, attempt).is_some() {
            settled += 1;
        }
    }
    assert_eq!(settled, TASKS);
    assert!(ledger.held().is_empty());
}

/// 结果交出时任务换阶段是一次持锁完成的：另一个线程在任何时刻清点，已经收下的任务一个也不少。
/// 换阶段拆成「先移出、再放进结果待发」两步时，这里会偶尔清点到少了一个。
#[test]
fn a_task_is_never_missing_from_the_ledger_while_it_finishes() {
    const TASKS: usize = 4000;
    let ledger = Ledger::default();
    let accepted = AtomicUsize::new(0);
    let done = AtomicBool::new(false);
    std::thread::scope(|scope| {
        scope.spawn(|| {
            for i in 0..TASKS {
                let task_id = format!("task-{i}");
                ledger.accept(&assign(&task_id, 1, "run")).unwrap();
                accepted.store(i + 1, Ordering::SeqCst);
                ledger.started(&task_id, 1);
                ledger.finish(result(&task_id, 1));
            }
            done.store(true, Ordering::SeqCst);
        });
        while !done.load(Ordering::SeqCst) {
            let accepted_before = accepted.load(Ordering::SeqCst);
            let listed = ledger.held().len();
            assert!(
                listed >= accepted_before,
                "{accepted_before} tasks were accepted, but only {listed} are held"
            );
            std::thread::yield_now();
        }
    });
    assert_eq!(ledger.held().len(), TASKS);
}

#[tokio::test]
async fn the_result_of_an_abandoned_task_is_dropped() {
    let ledger = Ledger::default();
    let mut cancel = ledger.accept(&assign("abandoned", 1, "run")).unwrap();
    ledger.started("abandoned", 1);
    start(&ledger, "other", 1, "run");

    ledger.abandon("abandoned", 1);
    assert_eq!(*cancel.borrow_and_update(), Some(true), "killed at once");
    assert_eq!(
        held(&ledger),
        [entry("abandoned", 1, true), entry("other", 1, true)],
        "still held until it ends"
    );

    ledger.finish(result("abandoned", 1));
    ledger.finish(result("other", 1));
    assert_eq!(held(&ledger), [entry("other", 1, true)]);
    // 被放弃的结果没有排进待发：先发出的是后一个任务的结果。
    assert_eq!(sent(&ledger).await, ("other".into(), 1));
    assert_eq!(ledger.unacked().len(), 1);
}

#[tokio::test]
async fn an_abandoned_result_that_is_waiting_for_its_ack_is_deleted() {
    let ledger = Ledger::default();
    start(&ledger, "a", 1, "run");
    ledger.finish(result("a", 1));
    sent(&ledger).await;
    ledger.abandon("a", 1);
    assert!(ledger.held().is_empty());
    assert!(ledger.unacked().is_empty());
}

/// 结果已交出、还没发出时才放弃：照常发出，由控制面不接受它（和 Agent 一直以来的做法一样）。
#[tokio::test]
async fn an_abandoned_result_that_is_not_sent_yet_is_still_sent() {
    let ledger = Ledger::default();
    start(&ledger, "a", 1, "run");
    ledger.finish(result("a", 1));
    ledger.abandon("a", 1);
    assert_eq!(sent(&ledger).await, ("a".into(), 1));
}

/// 被放弃的任务结束时没有结果要发，但手上少了一个任务：叫醒等着的主循环，让它重新判断自更新的排空
/// （没有这个叫醒，要等到下一次心跳或别的消息才看得到手上已经没有任务）。
#[tokio::test]
async fn an_abandoned_task_that_ends_wakes_the_waiter() {
    let ledger = Arc::new(Ledger::default());
    start(&ledger, "a", 1, "run");
    ledger.abandon("a", 1);
    let waiting = tokio::spawn({
        let ledger = ledger.clone();
        async move { ledger.discarded().await }
    });
    tokio::task::yield_now().await;
    assert!(!waiting.is_finished(), "the task is still running");

    ledger.finish(result("a", 1));
    tokio::time::timeout(Duration::from_secs(5), waiting)
        .await
        .expect("nobody was woken")
        .unwrap();
    assert!(ledger.held().is_empty());
}

/// 被放弃的任务结束时主循环正忙着别的（没人在等）：叫醒留到下一次，不会丢。
#[tokio::test]
async fn the_wake_for_an_abandoned_task_is_kept_until_someone_waits() {
    let ledger = Ledger::default();
    start(&ledger, "a", 1, "run");
    ledger.abandon("a", 1);
    ledger.finish(result("a", 1));
    tokio::time::timeout(Duration::from_secs(5), ledger.discarded())
        .await
        .expect("the wake was lost");
}

#[test]
fn abandoning_a_task_that_is_not_held_does_nothing() {
    let ledger = Ledger::default();
    ledger.abandon("a", 1);
    assert!(ledger.held().is_empty());
}

/// 协议上一个任务 ID 只有一个尝试（重试是新任务，有新的任务 ID），到不了「同一个任务 ID 有两个尝试在手上」；
/// 台账不依赖这一点：两个尝试各占一格，一个的结果被 Ack 时另一个还在手上，任务没有落定，不写结束标记。
#[tokio::test]
async fn attempts_that_share_a_task_id_are_held_apart() {
    let ledger = Ledger::default();
    start(&ledger, "t", 2, "run");
    ledger.accept(&assign("t", 1, "run")).unwrap();
    assert_eq!(
        held(&ledger),
        [entry("t", 1, false), entry("t", 2, true)],
        "listed by task and attempt"
    );

    // 第一个尝试的结果被 Ack 时，同一个任务 ID 的第二个还在手上：没有落定，不写结束标记。
    ledger.started("t", 1);
    ledger.finish(result("t", 1));
    assert_eq!(sent(&ledger).await, ("t".into(), 1));
    assert!(ledger.ack("t", 1).is_none());
    assert_eq!(held(&ledger), [entry("t", 2, true)]);

    ledger.finish(result("t", 2));
    assert_eq!(sent(&ledger).await, ("t".into(), 2));
    assert!(ledger.ack("t", 2).is_some());
    assert!(ledger.held().is_empty());
}

/// 同一个任务 ID 的另一个尝试的结果已交出、还没发出，也算还在手上（同样是协议到不了的情况）。
#[tokio::test]
async fn an_unsent_result_keeps_its_task_id_unsettled() {
    let ledger = Ledger::default();
    start(&ledger, "t", 1, "run");
    start(&ledger, "t", 2, "run");
    ledger.finish(result("t", 1));
    assert_eq!(sent(&ledger).await, ("t".into(), 1));
    ledger.finish(result("t", 2));
    assert!(ledger.ack("t", 1).is_none());
    assert_eq!(sent(&ledger).await, ("t".into(), 2));
    assert!(ledger.ack("t", 2).is_some());
}

#[tokio::test]
async fn a_run_ends_when_its_last_task_is_acked() {
    let ledger = Ledger::default();
    start(&ledger, "a", 1, "run");
    start(&ledger, "b", 1, "run");
    start(&ledger, "other", 1, "other-run");
    ledger.finish(result("a", 1));
    ledger.finish(result("b", 1));
    sent(&ledger).await;
    sent(&ledger).await;

    assert_eq!(ledger.ack("a", 1).unwrap().run_ended, None);
    assert_eq!(
        ledger.ack("b", 1).unwrap().run_ended.as_deref(),
        Some("run")
    );
}

/// 同一次运行里别的任务的结果已交出、还没发出，运行也还没结束。
#[tokio::test]
async fn a_run_does_not_end_while_another_task_of_it_has_an_unsent_result() {
    let ledger = Ledger::default();
    start(&ledger, "a", 1, "run");
    start(&ledger, "b", 1, "run");
    ledger.finish(result("a", 1));
    sent(&ledger).await;
    ledger.finish(result("b", 1));

    assert_eq!(ledger.ack("a", 1).unwrap().run_ended, None);
    assert_eq!(sent(&ledger).await, ("b".into(), 1));
    assert_eq!(
        ledger.ack("b", 1).unwrap().run_ended.as_deref(),
        Some("run")
    );
}

#[tokio::test]
async fn only_a_result_that_was_sent_can_be_acked() {
    let ledger = Ledger::default();
    start(&ledger, "a", 1, "run");
    assert!(ledger.ack("a", 1).is_none(), "still running");
    ledger.finish(result("a", 1));
    assert!(ledger.ack("a", 1).is_none(), "not sent yet");
    assert_eq!(held(&ledger), [entry("a", 1, true)]);
    sent(&ledger).await;
    assert!(ledger.ack("a", 1).is_some());
    assert!(ledger.ack("a", 1).is_none(), "acked twice");
}

#[tokio::test]
async fn results_are_sent_in_the_order_they_were_handed_over() {
    let ledger = Ledger::default();
    for task_id in ["c", "a", "b"] {
        start(&ledger, task_id, 1, "run");
    }
    for task_id in ["b", "c", "a"] {
        ledger.finish(result(task_id, 1));
    }
    for task_id in ["b", "c", "a"] {
        assert_eq!(sent(&ledger).await, (task_id.into(), 1));
    }
}

#[tokio::test]
async fn next_result_waits_for_a_result_to_be_handed_over() {
    let ledger = Arc::new(Ledger::default());
    start(&ledger, "a", 1, "run");
    let waiting = tokio::spawn({
        let ledger = ledger.clone();
        async move { sent(&ledger).await }
    });
    tokio::task::yield_now().await;
    assert!(!waiting.is_finished());
    ledger.finish(result("a", 1));
    assert_eq!(waiting.await.unwrap(), ("a".into(), 1));
}

/// 断线期间交出的结果，重连时当作待 Ack 重发，按任务和尝试排序，先于之后交出的结果。
#[tokio::test]
async fn results_handed_over_while_disconnected_are_resent_in_order() {
    let ledger = Ledger::default();
    for task_id in ["a", "b", "c"] {
        start(&ledger, task_id, 1, "run");
    }
    ledger.finish(result("b", 1));
    ledger.finish(result("a", 1));
    assert!(
        ledger.unacked().is_empty(),
        "not sent on any connection yet"
    );

    let listed = ledger.hello();
    assert_eq!(listed.len(), 3);
    let (resent, given_up) = ledger.resend();
    let resent: Vec<_> = resent.into_iter().map(|r| r.task_id).collect();
    assert!(given_up.is_empty());
    assert_eq!(resent, ["a", "b"]);

    ledger.finish(result("c", 1));
    assert_eq!(sent(&ledger).await, ("c".into(), 1));
}

/// #1231：一条结果最多发这么多次；到了上限的那次重连不再发它，从台账里拿掉（不再出现在心跳里），
/// 由调用方记日志。控制面按连续两次心跳都没有上报判 agent_lost、照重试配置重跑。
#[tokio::test]
async fn a_result_is_not_resent_beyond_the_send_limit() {
    let ledger = Ledger::default();
    start(&ledger, "a", 1, "run");
    ledger.finish(result("a", 1));
    // 同一条连接里第一次发出，算一次。
    assert_eq!(sent(&ledger).await, ("a".into(), 1));
    // 上界写死，不跟着 MAX_RESULT_SENDS 走：常量被改大时测试要在这里失败（下面的断言），
    // 而不是跟着常量转上亿次（评审实测把它改成 u32::MAX 时跑了 13 分钟）。
    // 经一个变量再断言：clippy 的 assertions_on_constants 只认常量表达式，这里要的正是「常量改大就失败」。
    let limit = MAX_RESULT_SENDS;
    assert!(limit <= 20, "上限改大时这个测试也要跟着改");
    for round in 1..limit.min(20) {
        ledger.hello();
        let (resent, given_up) = ledger.resend();
        assert_eq!(resent.len(), 1, "第 {round} 次重连");
        assert!(given_up.is_empty(), "第 {round} 次重连就到上限了");
    }
    ledger.hello();
    let (resent, given_up) = ledger.resend();
    assert!(resent.is_empty());
    assert_eq!(given_up.len(), 1);
    assert_eq!(given_up[0].task_id, "a");
    assert_eq!(given_up[0].attempt, 1);
    assert_eq!(given_up[0].sends, MAX_RESULT_SENDS);
    assert!(ledger.unacked().is_empty());
    assert!(held(&ledger).is_empty(), "任务不再出现在心跳里");
}

/// #1231：控制面回 Nack 后这条结果从台账里拿掉，不再重发；返回它发过几次。
#[tokio::test]
async fn a_nacked_result_is_dropped_and_not_resent() {
    let ledger = Ledger::default();
    start(&ledger, "a", 1, "run");
    ledger.finish(result("a", 1));
    assert_eq!(sent(&ledger).await, ("a".into(), 1));

    assert_eq!(ledger.nack("a", 1), Some(1));
    ledger.hello();
    assert!(ledger.resend().0.is_empty());
    assert!(ledger.unacked().is_empty());
    assert!(held(&ledger).is_empty(), "任务不再出现在心跳里");
    // 再来一次：已经没有这条结果了。
    assert_eq!(ledger.nack("a", 1), None);
}

/// #1231：还没发出的结果收到 Nack（协议上到不了，控制面没收到就不会拒收）：不当成待 Ack 的结果删掉，
/// 照常发出——它还没有被任何人看过。
#[tokio::test]
async fn a_nack_for_a_result_that_was_not_sent_yet_is_ignored() {
    let ledger = Ledger::default();
    start(&ledger, "a", 1, "run");
    ledger.finish(result("a", 1));
    assert_eq!(ledger.nack("a", 1), None);
    assert_eq!(sent(&ledger).await, ("a".into(), 1));
}

#[test]
fn cancel_reaches_a_running_task_and_a_forced_cancel_escalates() {
    let ledger = Ledger::default();
    let mut cancel = ledger.accept(&assign("a", 1, "run")).unwrap();
    assert_eq!(*cancel.borrow_and_update(), None);
    assert!(ledger.cancel("a", 1, false));
    assert_eq!(*cancel.borrow_and_update(), Some(false));
    assert!(ledger.cancel("a", 1, true));
    assert_eq!(*cancel.borrow_and_update(), Some(true));
    assert!(ledger.cancel("a", 1, false));
    assert_eq!(*cancel.borrow(), Some(true), "never downgraded");
}

#[test]
fn only_a_running_task_can_be_cancelled() {
    let ledger = Ledger::default();
    assert!(!ledger.cancel("a", 1, false), "unknown");
    start(&ledger, "a", 1, "run");
    ledger.finish(result("a", 1));
    assert!(!ledger.cancel("a", 1, false), "already finished");
}

#[test]
fn cancel_all_reaches_the_running_tasks_only() {
    let ledger = Ledger::default();
    let mut running = ledger.accept(&assign("running", 1, "run")).unwrap();
    start(&ledger, "finished", 1, "run");
    ledger.finish(result("finished", 1));
    assert_eq!(ledger.cancel_all(false), 1);
    assert_eq!(*running.borrow_and_update(), Some(false));
}

#[test]
fn calls_are_only_available_to_a_running_task() {
    let ledger = Ledger::default();
    let task = AssignTask {
        referenced_agents: vec![ReferencedAgent {
            name: "peer".into(),
            ..Default::default()
        }],
        ..assign("a", 1, "run")
    };
    let cancel = ledger.accept(&task).unwrap();
    let calls = ledger.calls_of("a", 1).expect("running");
    assert_eq!(calls.referenced.len(), 1);
    assert_eq!(calls.referenced[0].name, "peer");
    ledger.cancel("a", 1, false);
    assert!(calls.cancel.has_changed().unwrap());
    assert!(cancel.has_changed().unwrap());
    ledger.finish(result("a", 1));
    assert!(ledger.calls_of("a", 1).is_none());
    assert!(ledger.calls_of("unknown", 1).is_none());
}

fn success_of(task_id: &str, text: usize) -> TaskResult {
    TaskResult {
        status: TaskStatus::Success.into(),
        outputs_json: "x".repeat(text),
        agent_time_unix_ms: 111,
        monotonic_ms: 222,
        ..result(task_id, 1)
    }
}

fn failed_of(task_id: &str, message: &str, location: &str) -> TaskResult {
    TaskResult {
        status: TaskStatus::Failed.into(),
        error: Some(Box::new(crate::proto::TaskError {
            kind: ErrorKind::EnvError.into(),
            message: message.into(),
            location: location.into(),
        })),
        agent_time_unix_ms: 111,
        monotonic_ms: 222,
        ..result(task_id, 1)
    }
}

/// 一个台账里只有一个已经发出、没 Ack 的结果。
async fn unacked_with(finished: TaskResult) -> Ledger {
    let ledger = Ledger::default();
    start(&ledger, &finished.task_id, 1, "run");
    ledger.finish(finished);
    ledger.next_result().await;
    ledger
}

/// 控制面用「消息超过上限」拒绝之后：整条消息超过上限的结果（待发的、待 Ack 的）换成失败，别的不动（#723）。
#[tokio::test]
async fn results_over_the_message_limit_are_replaced_by_a_failure_and_the_rest_are_kept() {
    let ledger = Ledger::default();
    for id in ["big-sent", "big-unsent", "small", "running"] {
        start(&ledger, id, 1, "run");
    }
    ledger.finish(success_of("big-sent", 10_000));
    ledger.finish(success_of("small", 10));
    // big-sent 已经发出（待 Ack），big-unsent 还没发出
    assert_eq!(ledger.next_result().await.task_id, "big-sent");
    ledger.finish(success_of("big-unsent", 10_000));

    assert_eq!(ledger.replace_results_over(5_000), 2);
    // 发出的顺序不变：先是没超过的 small（原样），再是换过的 big-unsent（还没发出的也换）
    let next = ledger.next_result().await;
    assert_eq!(
        next,
        success_of("small", 10),
        "没超过的不动（成功的结果不能因为被拒的是别的消息就变成失败）"
    );
    let next = ledger.next_result().await;
    assert_eq!(next.task_id, "big-unsent");
    assert_eq!(next.status(), TaskStatus::Failed);

    let unacked: HashMap<String, TaskResult> = ledger
        .unacked()
        .into_iter()
        .map(|r| (r.task_id.clone(), r))
        .collect();
    let replaced = &unacked["big-sent"];
    assert_eq!(replaced.status(), TaskStatus::Failed);
    assert_eq!(replaced.outputs_json, "");
    assert_eq!(
        (replaced.agent_time_unix_ms, replaced.monotonic_ms),
        (111, 222)
    );
    let error = replaced.error.as_ref().expect("失败带着原因");
    assert_eq!(error.kind(), ErrorKind::NodeError);
    assert!(
        error
            .message
            .contains("超过控制面接收一条消息的上限 5000 字节"),
        "{}",
        error.message
    );
    // 写的是整条消息的大小，和控制面日志里的 `message size N` 同一个数
    assert!(
        error.message.contains(&format!(
            "有 {} 字节",
            result_message_size(&success_of("big-sent", 10_000))
        )),
        "{}",
        error.message
    );
    assert!(replaced.encoded_len() < 5_000);
    // 执行中的任务也不动
    assert_eq!(held(&ledger).len(), 4);
    // 已经够小的再换一遍：没有要换的
    assert_eq!(ledger.replace_results_over(5_000), 0);
}

/// 边界：整条消息正好等于上限的不换，多 1 个字节的换（控制面也是这样量的）。成功变失败是最坏的方向：上限以下的
/// 成功结果不论多大（离上限只差 1 个字节、一半、很远）都原样留着。
#[tokio::test]
async fn a_result_is_replaced_exactly_when_the_whole_message_is_over_the_limit() {
    let size = result_message_size(&success_of("edge", 10_000));
    // 结果自己的编码比整条消息小：按它比的话上限正好卡在这几个字节里的那一条就换不掉
    assert!(success_of("edge", 10_000).encoded_len() < size);
    for limit in [size, size + 1, size + size / 2, size * 2, size * 1000] {
        let ledger = unacked_with(success_of("edge", 10_000)).await;
        assert_eq!(ledger.replace_results_over(limit), 0, "上限 {limit}");
        assert_eq!(ledger.unacked(), [success_of("edge", 10_000)]);
    }
    // 上限是消息的一半、一半多一点、少 1 个字节：换（它们都比这条消息小）
    for limit in [size - 1, size - 4, size - 5, size - 6, size / 2] {
        let ledger = unacked_with(success_of("edge", 10_000)).await;
        assert_eq!(ledger.replace_results_over(limit), 1, "上限 {limit}");
        assert_eq!(ledger.unacked()[0].status(), TaskStatus::Failed);
    }
}

/// 换掉之后写明原来的状态：成功的写成功，失败的写失败、带着出错的位置和原来文字的开头（不是全文）；类型 node_error。
#[tokio::test]
async fn the_replacement_says_what_the_result_was_and_what_to_do() {
    let ledger = unacked_with(success_of("was-ok", 10_000)).await;
    ledger.replace_results_over(1_000);
    let error = ledger.unacked()[0].error.clone().unwrap();
    assert_eq!(error.kind(), ErrorKind::NodeError);
    assert!(
        error.message.starts_with("任务成功了，结果有 "),
        "{}",
        error.message
    );
    assert!(error.message.contains("按重试配置重跑"));
    assert!(error.message.contains("办法："));
    assert!(!error.message.contains("原来的失败文字"));
    assert_eq!(error.location, "");

    // 原来的失败：1 万个「中」（3 万字节）加开头；换掉之后只留 2 KiB 左右的开头，截在字符边界上
    let text = format!("开头：{}", "中".repeat(10_000));
    let ledger = unacked_with(failed_of("was-failed", &text, "mod.fn 第 7 行")).await;
    ledger.replace_results_over(10_000);
    let replaced = ledger.unacked()[0].clone();
    assert_eq!(replaced.status(), TaskStatus::Failed);
    let error = replaced.error.clone().unwrap();
    assert_eq!(
        error.kind(),
        ErrorKind::NodeError,
        "原来的类型不带过来，一律 node_error"
    );
    assert!(
        error.message.starts_with("任务失败了，失败的结果有 "),
        "{}",
        error.message
    );
    assert!(error.message.contains("原来的失败文字，只留开头 "));
    assert!(
        error
            .message
            .contains(&format!("（共 {} 字节）", text.len()))
    );
    assert!(error.message.contains("开头：中中中"));
    assert_eq!(error.location, "mod.fn 第 7 行", "出错的位置带着");
    assert!(replaced.encoded_len() < 4_000, "{}", replaced.encoded_len());
    assert_eq!(
        (replaced.agent_time_unix_ms, replaced.monotonic_ms),
        (111, 222)
    );

    // 失败文字本来就很短：全文带上
    let ledger = unacked_with(failed_of("short", "boom", "")).await;
    ledger.replace_results_over(10);
    let error = ledger.unacked()[0].error.clone().unwrap();
    assert!(
        error.message.contains("原来的失败文字（全文）：\nboom"),
        "{}",
        error.message
    );
}

/// 取消的结果文字是固定的短句：不换（换成失败会让取消的任务被当成失败去重试）。
#[tokio::test]
async fn a_cancelled_result_is_never_replaced() {
    let cancelled = TaskResult {
        status: TaskStatus::Cancelled.into(),
        ..failed_of("cancelled", "任务已取消，已终止进程树", "")
    };
    let ledger = unacked_with(cancelled.clone()).await;
    assert_eq!(ledger.replace_results_over(1), 0);
    assert_eq!(ledger.unacked(), [cancelled]);
}

/// 保留期扫描：不再在手上的任务忘掉它属于哪次运行，在手上的（含结果已交出的）保留。
#[tokio::test]
async fn a_sweep_forgets_the_runs_of_tasks_that_are_no_longer_held() {
    let ledger = Ledger::default();
    start(&ledger, "gone", 1, "run");
    start(&ledger, "unsent", 1, "run");
    start(&ledger, "running", 1, "other-run");
    ledger.abandon("gone", 1);
    ledger.finish(result("gone", 1));
    ledger.finish(result("unsent", 1));

    let held: HashSet<String> = ledger.held().into_iter().map(|t| t.task_id).collect();
    assert_eq!(held.len(), 2);
    assert!(ledger.holds_task("unsent") && ledger.holds_task("running"));
    assert!(!ledger.holds_task("gone"));
    assert_eq!(ledger.forget_runs_except(&held), ["gone"]);
    let mut tasks = ledger.tasks_of_run("run");
    tasks.sort();
    assert_eq!(tasks, ["unsent"]);
    assert_eq!(ledger.tasks_of_run("other-run"), ["running"]);
}
