//! 任务台账：Agent 手上的每个（任务, 尝试）走到了派发协议的哪一步，由这里独占。
//!
//! 一个（任务, 尝试）在台账里只有一个阶段，只往前走，最后离开台账：
//!
//! ```text
//! 执行中（收下、已启动） ──结束并交出结果──▶ 结果待发 ──发出──▶ 待 Ack ──Ack──▶ 离开台账
//! ```
//!
//! **手上的任务就是台账里的全部任务**（[`Ledger::held`]）：Hello、心跳、自更新排空、保留期扫描、Ack 之后判断任务和运行
//! 是否结束，问的都是同一份。结果交出之前任务在「执行中」，交出之后在「结果待发」；换阶段是在一次持锁里完成的，
//! 所以从任何时刻看台账，任务都恰好在一个阶段里，不会两边都看不到（Hello 漏报，#132），也不会两边都看到
//! （Ack 来得太快，任务还当成在执行，漏写结束标记，#117）。
//!
//! 控制面在 Welcome 里放弃的任务：还在执行的被强制取消，结束时结果直接丢弃，不再上报；结果还没 Ack 的直接删掉。
//! 被放弃的任务结束时没有结果要发，手上却少了一个任务：[`Ledger::discarded`] 叫醒主循环，让它重新判断自更新的排空。
//!
//! 台账的操作和 `scripts/verify-dispatch/model/TaskDispatch.tla` 里 Agent 一侧的动作一一对应：
//! [`Ledger::accept`] 是 `AgentRecv` 的 assign，[`Ledger::started`] 是 `AgentStart`，[`Ledger::finish`] 是 `AgentFinish`，
//! [`Ledger::next_result`] 是 `AgentSendResult`，[`Ledger::resend`] 是 `AgentConnect` 之后的重发（含到了重发上限时丢掉结果），
//! [`Ledger::ack`] 是 `AgentRecv` 的 ack，[`Ledger::nack`] 是 `AgentRecv` 的 nack（控制面拒收，结果不再重发），
//! [`Ledger::hello`] 是 `AgentConnect`，[`Ledger::abandon`] 是 `AgentWelcome` 里的 ABANDON，
//! [`Ledger::cancel`] 是 `AgentRecv` 的 cancel（超时进入收尾时间时 `run_task` 也调用它，给这个任务的取消信号发一次
//! 优雅取消、让正在进行的能力调用放弃：这个调用方不是协议消息，模型里没有它，也不把它算进 `stopSig`），
//! [`Ledger::held`] 是 `AgentHeartbeat` 和 `AgentWelcome` 里的心跳。

use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Mutex;

use tokio::sync::{Notify, watch};

use crate::proto::{AssignTask, ErrorKind, ReferencedAgent, RunningTask, TaskResult, TaskStatus};
use crate::serve::result_message_size;
use crate::{calls, executor};

/// 任务 ID 和尝试。
type Key = (String, u32);

/// 台账。可以在几个线程和任务之间共享（[`crate::runtime::Runtime`] 持有它）。
#[derive(Default)]
pub(crate) struct Ledger {
    state: Mutex<State>,
    /// 有结果交出时叫醒 [`Ledger::next_result`]。
    handed: Notify,
    /// 任务不交出结果就离开台账时（被放弃的任务结束）叫醒 [`Ledger::discarded`]。
    discarded: Notify,
}

#[derive(Default)]
struct State {
    /// 手上的任务各在哪个阶段；按（任务 ID, 尝试）排序。
    attempts: BTreeMap<Key, Stage>,
    /// 任务属于哪次运行（任务 ID → 运行 ID）：收下任务时登记，保留期扫描时去掉已经不在手上的。
    /// 任务不在手上之后还要查得到它的运行：结果被 Ack 时据此判断运行是否结束（[`Ledger::ack`]）。
    runs: HashMap<String, String>,
    /// 下一个交出的结果的序号：结果按交出的先后发出。
    next_order: u64,
}

enum Stage {
    /// 执行中：收下之后（含安装节点包的时间）、结束并交出结果之前。
    Running(Running),
    /// 结果已交出，还没发出。
    Handed { order: u64, finished: Finished },
    /// 结果已发出（或新连接开始时收下、等着重发），还没收到 Ack。
    Unacked(Finished),
}

struct Running {
    cancel: watch::Sender<Option<bool>>,
    /// 执行器子进程已经启动（已发出 TaskStarted）。
    started: bool,
    /// 控制面放弃了它：已被强制取消，结束时结果直接丢弃。
    abandoned: bool,
    /// 任务通过「Agent」类型的输入引用的 Agent：节点只能调用它们和自己的能力（[`calls`]）。
    referenced_agents: Vec<ReferencedAgent>,
}

/// 已经结束的任务：要上报的结果，和它结束之前执行器子进程有没有启动过。
#[derive(Default)]
struct Finished {
    result: TaskResult,
    /// 结束时 [`Running::started`] 的值，之后不再变。没启动就结束的（安装失败、开发版本没有加载等）是 false。
    started: bool,
    /// 这条结果已经发出过几次（#1231）：每发一次加一，到了 [`MAX_RESULT_SENDS`] 还没有 Ack 就丢掉（[`Ledger::resend`]）。
    sends: u32,
}

/// 一条结果最多发几次（#1231）：控制面遇到暂时性的失败（数据库连不上、争用、借不到连接、语句没跑完）会结束这条流，
/// Agent 重连后重发同一条结果；重发不能没有尽头。每发一次加一（同一条连接里发出算一次，之后每次重连开头重发各算一次），
/// 到这次数还没有 Ack 就从台账里拿掉、记一行日志，任务不再出现在心跳里，控制面按连续两次心跳都没有上报判 agent_lost、
/// 照重试配置重跑。
///
/// 取 10：重连等待从 0.5 秒翻倍、最多 10 秒，10 次至少四十多秒，一次数据库抖动到不了上限，一直没有结果则在一分钟
/// 上下停下，不无限重连重发（#1231）。
const MAX_RESULT_SENDS: u32 = 10;

impl Running {
    /// 发出取消请求。优雅取消之后再收到强制取消会升级为立即杀掉。
    fn signal(&self, force: bool) {
        self.cancel.send_if_modified(|current| {
            let next = Some(current.unwrap_or(false) || force);
            let changed = *current != next;
            *current = next;
            changed
        });
    }
}

impl Stage {
    /// 执行器子进程启动过没有：执行中的看现在，已经结束的看结束时。
    fn started(&self) -> bool {
        match self {
            Stage::Running(running) => running.started,
            Stage::Handed { finished, .. } | Stage::Unacked(finished) => finished.started,
        }
    }

    /// 结果待发 → 待 Ack；其它阶段不动。
    fn mark_sent(&mut self) {
        if let Stage::Handed { finished, .. } = self {
            *self = Stage::Unacked(std::mem::take(finished));
        }
    }
}

impl State {
    /// 手上的任务（任务 ID、尝试、执行器子进程启动过没有）：台账里的每个阶段都算，已经交出结果的也算；
    /// 启动过没有按真实的值报，没启动就结束的任务（安装失败等）到结果被 Ack 之前都报没启动过。
    /// 这是「手上」唯一的定义，其余都从它来。
    fn on_hand(&self) -> impl Iterator<Item = (&Key, bool)> {
        self.attempts
            .iter()
            .map(|(key, stage)| (key, stage.started()))
    }

    fn held(&self) -> Vec<RunningTask> {
        self.on_hand()
            .map(|((task_id, attempt), started)| RunningTask {
                task_id: task_id.clone(),
                attempt: *attempt,
                started,
            })
            .collect()
    }

    fn holds_task(&self, task_id: &str) -> bool {
        self.on_hand().any(|((id, _), _)| id == task_id)
    }

    /// 交出最早的、还没发出的结果，记为待 Ack。
    fn send_next(&mut self) -> Option<TaskResult> {
        let key = self
            .attempts
            .iter()
            .filter_map(|(key, stage)| match stage {
                Stage::Handed { order, .. } => Some((*order, key)),
                _ => None,
            })
            .min()
            .map(|(_, key)| key.clone())?;
        let stage = self.attempts.get_mut(&key)?;
        stage.mark_sent();
        match stage {
            Stage::Unacked(finished) => {
                finished.sends += 1;
                Some(finished.result.clone())
            }
            _ => None,
        }
    }
}

/// 任务落定（[`Ledger::ack`]）：这个任务 ID 下最后一个还在手上的（任务, 尝试）的结果被 Ack 了。
pub(crate) struct Settled {
    /// 它所属的运行里没有别的任务还在手上时，这次运行的 ID：运行在这台 Agent 上结束了。
    pub(crate) run_ended: Option<String>,
}

/// 到了重发上限、被丢掉的结果（[`Ledger::resend`]）：调用方记一行日志。
pub(crate) struct GivenUp {
    pub(crate) task_id: String,
    pub(crate) attempt: u32,
    /// 发过几次。
    pub(crate) sends: u32,
}

/// 换掉超过控制面一条消息上限的结果（[`Ledger::replace_results_over`]）：失败，类型 `node_error`（和控制面自己把超过
/// 输出上限的结果换成失败一致，会照 `retries` 重跑）；写明原来是成功还是失败、整条消息多大、上限多大、怎么办。
/// 原来是失败的，出错的位置带着，原来的文字留开头一段（只是帮着认出是哪里出的错，不是原文）。时钟读数保留：结束的时刻没变。
fn too_big(old: &TaskResult, size: usize, limit: usize) -> TaskResult {
    /// 原来的失败文字留下的开头。
    const KEPT_HEAD_BYTES: usize = 2 * 1024;
    let advice =
        "办法：让节点的输出或失败文字小一些；这个上限是部署控制面的人设的，需要的话请他调大。";
    let (was, head, location) = match &old.error {
        Some(error) if old.status() != TaskStatus::Success => {
            let head = executor::truncate_at_boundary(error.message.clone(), KEPT_HEAD_BYTES);
            let omitted = error.message.len() - head.len();
            let head = if omitted == 0 {
                format!("原来的失败文字（全文）：\n{head}")
            } else {
                format!(
                    "原来的失败文字，只留开头 {} 字节（共 {} 字节）：\n{head}",
                    head.len(),
                    error.message.len()
                )
            };
            ("任务失败了，失败的结果", Some(head), error.location.clone())
        }
        _ => ("任务成功了，结果", None, String::new()),
    };
    let mut message = format!(
        "{was}有 {size} 字节（整条消息），超过控制面接收一条消息的上限 {limit} 字节，没有送到：\
         结果已丢弃，任务按失败处理（类型 node_error，按重试配置重跑）。{advice}"
    );
    if let Some(head) = head {
        message.push_str("\n\n");
        message.push_str(&head);
    }
    let mut result = executor::failure_at(
        &AssignTask {
            task_id: old.task_id.clone(),
            attempt: old.attempt,
            ..Default::default()
        },
        ErrorKind::NodeError,
        message,
        location,
    );
    result.agent_time_unix_ms = old.agent_time_unix_ms;
    result.monotonic_ms = old.monotonic_ms;
    result
}

impl Ledger {
    /// 收下派发的任务（在收到 AssignTask 时同步调用：之后的心跳一定带上它），返回它的取消信号。
    /// 这个（任务, 尝试）已经在手上时不再收下，返回 None。
    pub(crate) fn accept(&self, task: &AssignTask) -> Option<executor::CancelSignal> {
        let mut state = self.state.lock().unwrap();
        let Entry::Vacant(slot) = state.attempts.entry((task.task_id.clone(), task.attempt)) else {
            return None;
        };
        let (cancel_tx, cancel) = watch::channel(None);
        slot.insert(Stage::Running(Running {
            cancel: cancel_tx,
            started: false,
            abandoned: false,
            referenced_agents: task.referenced_agents.clone(),
        }));
        state.runs.insert(task.task_id.clone(), task.run_id.clone());
        Some(cancel)
    }

    /// 执行器子进程已经启动。
    pub(crate) fn started(&self, task_id: &str, attempt: u32) {
        let mut state = self.state.lock().unwrap();
        if let Some(Stage::Running(running)) =
            state.attempts.get_mut(&(task_id.to_string(), attempt))
        {
            running.started = true;
        }
    }

    /// 任务结束：在一次持锁里把「执行中」换成「结果待发」，带着结束时执行器有没有启动过（心跳和 Hello 据此报
    /// `started`）。被放弃的任务的结果丢弃，任务也不再在手上：没有结果要发，叫醒 [`Ledger::discarded`]。
    pub(crate) fn finish(&self, result: TaskResult) -> bool {
        let key = (result.task_id.clone(), result.attempt);
        let (abandoned, wake) = {
            let mut state = self.state.lock().unwrap();
            let previous = state.attempts.remove(&key);
            debug_assert!(
                matches!(previous, Some(Stage::Running(_))),
                "finished a task that was not running: {key:?}"
            );
            let (abandoned, started) = match previous {
                Some(Stage::Running(running)) => (running.abandoned, running.started),
                _ => (false, false),
            };
            let wake = if abandoned {
                &self.discarded
            } else {
                let order = state.next_order;
                state.next_order += 1;
                let finished = Finished {
                    result,
                    started,
                    sends: 0,
                };
                state
                    .attempts
                    .insert(key, Stage::Handed { order, finished });
                &self.handed
            };
            (abandoned, wake)
        };
        wake.notify_one();
        abandoned
    }

    /// 等到有任务不交出结果就离开了台账（被放弃的任务结束）：手上的任务少了一个，调用方要重新判断依赖「手上还有
    /// 几个」的事（自更新的排空，[`crate::update::Updater::poll`]）。[`Ledger::next_result`] 不会因此返回，
    /// 所以主循环的 `select!` 需要这一个分支。叫醒不会丢：没人在等时留到下一次调用。可以放进 `select!`。
    pub(crate) async fn discarded(&self) {
        self.discarded.notified().await;
    }

    /// 等到下一个要发出的结果（先交出的先发），记为待 Ack 并返回；连接断开时发不出去的留在待 Ack 里，
    /// 下一次连接重发（[`Ledger::unacked`]）。可以放进 `select!`：被取消时不会丢结果。
    pub(crate) async fn next_result(&self) -> TaskResult {
        loop {
            let next = self.state.lock().unwrap().send_next();
            if let Some(result) = next {
                return result;
            }
            self.handed.notified().await;
        }
    }

    /// 结果被 Ack。结果已发出（待 Ack）的才算；这个任务 ID 下没有别的（任务, 尝试）还在手上时任务落定，
    /// 并给出运行有没有结束（[`Settled`]）。控制面给每次重试一个新的任务 ID（`apps/server/src/engine/ids.ts`
    /// 的 `taskId` 把尝试算进去），协议上一个任务 ID 只有一个尝试，到不了「同一个任务 ID 有两个尝试在手上」；
    /// 这里仍按任务 ID 判断，是防着这种到不了的情况：任务目录按任务 ID 命名，别的尝试还在用它时不能写结束标记。
    pub(crate) fn ack(&self, task_id: &str, attempt: u32) -> Option<Settled> {
        let mut state = self.state.lock().unwrap();
        let key = (task_id.to_string(), attempt);
        if !matches!(state.attempts.get(&key), Some(Stage::Unacked(_))) {
            return None;
        }
        state.attempts.remove(&key);
        if state.holds_task(task_id) {
            return None;
        }
        let run_ended = state
            .runs
            .get(task_id)
            .filter(|run_id| {
                !state
                    .runs
                    .iter()
                    .any(|(other, run)| run == *run_id && state.holds_task(other))
            })
            .cloned();
        Some(Settled { run_ended })
    }

    /// 新连接开始时清点手上的任务（Hello 的 running_tasks）：断线期间（或连接之间）交出的结果当作待 Ack，
    /// 随后重发；清点和换阶段在同一次持锁里，任务要么还在执行，要么结果已交出，不会漏报（#132）。
    /// 每个任务的 `started` 是真实的值，已经结束的也一样。
    pub(crate) fn hello(&self) -> Vec<RunningTask> {
        let mut state = self.state.lock().unwrap();
        for stage in state.attempts.values_mut() {
            stage.mark_sent();
        }
        state.held()
    }

    /// 手上的任务（心跳的 running_tasks）：正在执行（含安装中）的，加上已经结束、结果还没收到 Ack 的，
    /// 包括结果已交出、还没发出的。每个任务的 `started` 是真实的值：没启动就结束的任务报 false。
    /// 按（任务 ID, 尝试）排序。
    pub(crate) fn held(&self) -> Vec<RunningTask> {
        self.state.lock().unwrap().held()
    }

    /// 还没收到 Ack 的结果，按（任务 ID, 尝试）排序。重发走 [`Ledger::resend`]（它要数次数、还要处理到上限的），
    /// 这个方法只在测试里用来断言台账里的结果。
    #[cfg(test)]
    pub(crate) fn unacked(&self) -> Vec<TaskResult> {
        let state = self.state.lock().unwrap();
        state
            .attempts
            .values()
            .filter_map(|stage| match stage {
                Stage::Unacked(finished) => Some(finished.result.clone()),
                _ => None,
            })
            .collect()
    }

    /// 新连接开始时重发待 Ack 的结果（先于心跳），每发一条给它的次数加一。到了 [`MAX_RESULT_SENDS`] 的从台账里拿掉、
    /// 不重发，放在返回的 [`GivenUp`] 里由调用方记日志（#1231）：一直不被接受的结果不能无限重连重发，任务由控制面按
    /// 连续两次心跳都没有上报判 agent_lost、照重试配置重跑。可以放进 `select!`。
    pub(crate) fn resend(&self) -> (Vec<TaskResult>, Vec<GivenUp>) {
        let mut state = self.state.lock().unwrap();
        let mut resent = Vec::new();
        let mut given_up = Vec::new();
        let mut drop = Vec::new();
        for (key, stage) in &mut state.attempts {
            let Stage::Unacked(finished) = stage else {
                continue;
            };
            if finished.sends >= MAX_RESULT_SENDS {
                given_up.push(GivenUp {
                    task_id: key.0.clone(),
                    attempt: key.1,
                    sends: finished.sends,
                });
                drop.push(key.clone());
                continue;
            }
            finished.sends += 1;
            resent.push(finished.result.clone());
        }
        for key in drop {
            state.attempts.remove(&key);
        }
        (resent, given_up)
    }

    /// 控制面拒收了这条结果、而且再发也不会被接受（Nack，#1231）：从台账里拿掉，不再重发、不再出现在心跳里，
    /// 返回它发过几次（调用方记日志）。任务照常按心跳里少了它判 agent_lost、由控制面按重试配置重跑。
    pub(crate) fn nack(&self, task_id: &str, attempt: u32) -> Option<u32> {
        let mut state = self.state.lock().unwrap();
        let key = (task_id.to_string(), attempt);
        let Stage::Unacked(finished) = state.attempts.get(&key)? else {
            return None;
        };
        let sends = finished.sends;
        state.attempts.remove(&key);
        Some(sends)
    }

    /// 控制面用「消息超过上限」拒绝了这条连接（上限 `limit` 字节，#674）：还没收到 Ack 的结果里，作为一条消息发出时
    /// 超过上限的换成失败（`node_error`，写明原来是成功还是失败、多大、上限多大、怎么办），不再原样重发——原样重发每次
    /// 都被拒，Agent 一直重连，任务一直 running，排在后面的结果和心跳也过不去（#723）。
    ///
    /// 比的是整条 `AgentMessage` 的大小（[`result_message_size`]），和控制面比的是同一个数：只比结果自己的编码，
    /// 差在上限边上的几个字节（字段标签和长度前缀）的那一条会被拒、不被换，永远发不出去。
    /// 没超过上限的不动：被拒的是别的消息（遥测）时，不能把成功的结果换成失败。取消的结果也不换：文字是固定的短句，
    /// 上限小到装不下它时连握手都过不去，到不了这里。返回换掉了几个。
    pub(crate) fn replace_results_over(&self, limit: usize) -> usize {
        let mut state = self.state.lock().unwrap();
        let mut replaced = 0;
        for stage in state.attempts.values_mut() {
            let finished = match stage {
                Stage::Handed { finished, .. } | Stage::Unacked(finished) => finished,
                Stage::Running(_) => continue,
            };
            let size = result_message_size(&finished.result);
            if size <= limit || finished.result.status() == TaskStatus::Cancelled {
                continue;
            }
            finished.result = too_big(&finished.result, size, limit);
            replaced += 1;
        }
        replaced
    }

    /// 控制面在 Welcome 里放弃了这个任务：结果还没 Ack 的直接删掉；还在执行的立即强制取消，结果不再上报；
    /// 结果已交出、还没发出的照常发出（控制面不再接受它）。返回是否直接删掉了一个等 Ack 的结果
    /// （这种尝试不会再走 Ack / Nack / finish，调用方要通知遥测缓冲清理它的表）。
    pub(crate) fn abandon(&self, task_id: &str, attempt: u32) -> bool {
        let mut state = self.state.lock().unwrap();
        let key = (task_id.to_string(), attempt);
        match state.attempts.get_mut(&key) {
            Some(Stage::Running(running)) => {
                running.abandoned = true;
                running.signal(true);
                false
            }
            Some(Stage::Unacked(_)) => {
                state.attempts.remove(&key);
                true
            }
            Some(Stage::Handed { .. }) | None => false,
        }
    }

    /// 取消一个任务。任务不在执行（不在手上，或已经结束）时返回 false，什么也不做。
    pub(crate) fn cancel(&self, task_id: &str, attempt: u32, force: bool) -> bool {
        let state = self.state.lock().unwrap();
        match state.attempts.get(&(task_id.to_string(), attempt)) {
            Some(Stage::Running(running)) => {
                running.signal(force);
                true
            }
            _ => false,
        }
    }

    /// 取消所有正在执行（含安装中）的任务，返回个数。
    pub(crate) fn cancel_all(&self, force: bool) -> usize {
        let state = self.state.lock().unwrap();
        let mut count = 0;
        for stage in state.attempts.values() {
            if let Stage::Running(running) = stage {
                running.signal(force);
                count += 1;
            }
        }
        count
    }

    /// 节点调用 Agent 能力时对任务的约束（[`calls::serve`]）：任务不在执行时为 None。
    pub(crate) fn calls_of(&self, task_id: &str, attempt: u32) -> Option<calls::TaskCalls> {
        let state = self.state.lock().unwrap();
        match state.attempts.get(&(task_id.to_string(), attempt)) {
            Some(Stage::Running(running)) => Some(calls::TaskCalls {
                referenced: running.referenced_agents.clone(),
                cancel: running.cancel.subscribe(),
            }),
            _ => None,
        }
    }

    /// 这个任务 ID 现在有没有（任务, 尝试）在手上。
    pub(crate) fn holds_task(&self, task_id: &str) -> bool {
        self.state.lock().unwrap().holds_task(task_id)
    }

    /// 属于这次运行的任务（不论还在不在手上，直到保留期扫描忘掉它们）。
    pub(crate) fn tasks_of_run(&self, run_id: &str) -> Vec<String> {
        let state = self.state.lock().unwrap();
        state
            .runs
            .iter()
            .filter(|(_, run)| run.as_str() == run_id)
            .map(|(task_id, _)| task_id.clone())
            .collect()
    }

    /// 保留期扫描：忘掉不在 `held` 里的任务属于哪次运行，返回它们（从现在开始算保留期）。
    pub(crate) fn forget_runs_except(&self, held: &HashSet<String>) -> Vec<String> {
        let mut forgotten = Vec::new();
        self.state.lock().unwrap().runs.retain(|task_id, _| {
            let on_hand = held.contains(task_id);
            if !on_hand {
                forgotten.push(task_id.clone());
            }
            on_hand
        });
        forgotten
    }
}

mod tests;
