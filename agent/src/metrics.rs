//! 任务指标（`ctx.metric`，#29）：按「任务 × 序列 × 单调时钟秒」合并，以及断线期间的有界排队。
//!
//! - 合并（[`Merger`]，每个任务一个）：序列是指标名加标签（#78），同一秒内不同序列的点分别合并。`gauge` 取这一秒最后一个值，并带这一秒的最小值和最大值；
//!   `counter` 取这一秒结束时的值（最小值、最大值与它相同）。非有限值被丢弃（SDK 已经丢弃过一次）。
//!   「秒」按 Agent 从事件管道读到上报时的单调时钟读数划分（ADR 0018，#174），不看 Agent 时间：Agent 时间中途
//!   倒退或往前跳，点都不会丢、不会并错；合并后的点带这一秒起点的读数（控制面折算成控制面时间），
//!   Agent 时间取这一秒里最后一次上报时 SDK 记录的时间。
//!   一秒结束后再留一秒宽限（读数在读管道时打，处理它稍晚一点：一秒最后时刻读到、下一秒才处理的值仍并入这一秒，
//!   不会变成重复点），宽限一结束就发出（[`Merger::take_due`]，按整秒对齐，而不是距上一批满一秒，#119），
//!   任务结束时发出全部。
//! - 排队（[`MetricQueue`]）：合并后的批次在这里等待发送，所有任务合计最多排队 `limit` 个点；
//!   超出时丢弃最早的点，按任务记下丢弃数，随这个任务下一次发出的批次（`dropped_points`）上报。
//!   一次写满只警告一次（与日志队列一致），又有一批不丢弃地放下之后再写满才再警告。
//!   发往控制面的遥测缓冲条目满时（#1375）丢弃新批次，点数和这里一样计入 `dropped_points`，不分配序号。

use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fmt;

use serde::de::{Deserialize, Deserializer, MapAccess, Visitor};

use crate::proto::{MetricBatch, MetricPoint};

/// 断开期间默认最多排队的指标点数（所有任务合计）。
pub const DEFAULT_METRIC_QUEUE_POINTS: usize = 500_000;
/// 这个上限最多能配到多少：一个点连标签在内存在一百多字节量级，一千万个点约一到两 GB；再大就不是「断开期间排一下队」，
/// 而是把 Agent 的内存撑爆的写法了（#1227）。
pub const MAX_METRIC_QUEUE_POINTS: usize = 10_000_000;
/// 网关每批最多收多少个点（`MetricBatch.points` 的配额，`apps/server` 那边按这个常量钉住配额）。
/// 批次不再在排队时合并（#1166），正常情况下一批就是任务的一秒，远少于它；超出配额的部分网关按 `keepFirst` 丢掉。
pub const MAX_BATCH_POINTS: usize = 10_000;
/// 一秒结束后再等这么多秒才发出它的点：在一秒最后时刻读到、下一秒才处理的事件仍并入那一秒，
/// 不会变成控制面按重复丢弃的同一秒第二个点。
pub const GRACE_SECONDS: i64 = 1;

/// 一个点的标签（键 → 值）：按键排序、键不重复，内容相同的标签比较时相等。
/// 不带标签时为空（不分配内存）。用排好序的数组而不是 `BTreeMap`：解析时只分配一次，
/// 合并时比较更快（基准 `merge_labeled_events`）。
#[derive(Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct Labels(Vec<(String, String)>);

impl Labels {
    pub fn new() -> Self {
        Self::default()
    }
}

/// 按键排序；同一个键出现多次时取最后一个值（与 JSON 对象里键重复时一致）。
impl FromIterator<(String, String)> for Labels {
    fn from_iter<I: IntoIterator<Item = (String, String)>>(pairs: I) -> Self {
        let mut pairs: Vec<(String, String)> = pairs.into_iter().collect();
        if pairs.len() > 1 {
            // 先倒过来再稳定排序：同一个键里原来靠后的排在前面，去重时保留的就是它。
            pairs.reverse();
            pairs.sort_by(|a, b| a.0.cmp(&b.0));
            pairs.dedup_by(|later, kept| later.0 == kept.0);
        }
        Self(pairs)
    }
}

impl IntoIterator for Labels {
    type Item = (String, String);
    type IntoIter = std::vec::IntoIter<(String, String)>;

    fn into_iter(self) -> Self::IntoIter {
        self.0.into_iter()
    }
}

/// 从事件 JSON 的 `labels` 对象（键 → 字符串值）解析，解析时排序一次。
impl<'de> Deserialize<'de> for Labels {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct LabelsVisitor;

        impl<'de> Visitor<'de> for LabelsVisitor {
            type Value = Labels;

            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("an object with string values")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Labels, A::Error> {
                let mut pairs = Vec::with_capacity(map.size_hint().unwrap_or(0));
                while let Some(pair) = map.next_entry()? {
                    pairs.push(pair);
                }
                Ok(pairs.into_iter().collect())
            }
        }

        deserializer.deserialize_map(LabelsVisitor)
    }
}

struct Bucket {
    counter: bool,
    /// 这一秒里最后一次上报的 Agent 时间（Unix 毫秒）。
    agent_time_ms: i64,
    value: f64,
    min: f64,
    max: f64,
}

impl Bucket {
    fn merge<K: Ord>(entry: Entry<'_, K, Bucket>, counter: bool, agent_time_ms: i64, value: f64) {
        entry
            .and_modify(|b| {
                b.agent_time_ms = agent_time_ms;
                b.value = value;
                b.min = b.min.min(value);
                b.max = b.max.max(value);
            })
            .or_insert(Bucket {
                counter,
                agent_time_ms,
                value,
                min: value,
                max: value,
            });
    }

    /// `second` 是这一秒的单调时钟读数（秒）。
    fn point(self, name: String, labels: Labels, second: i64) -> MetricPoint {
        let (min, max) = if self.counter {
            (self.value, self.value)
        } else {
            (self.min, self.max)
        };
        MetricPoint {
            name,
            time_unix_s: self.agent_time_ms.div_euclid(1000),
            value: self.value,
            min,
            max,
            labels: labels.into_iter().collect(),
            // 协议里 0 表示没有读数。
            monotonic_ms: (second * 1000).max(1),
        }
    }
}

/// 一个任务的指标合并器。
///
/// 不带标签与带标签的序列分开放：合并键里哪怕多一个空的标签字段，不带标签时（最常见）的合并就慢约四成
/// （基准 `merge_events`，docs/ARCHITECTURE.md §7.6）。
#[derive(Default)]
pub struct Merger {
    /// (指标名, 单调时钟秒) → 不带标签的序列这一秒合并后的值。
    plain: BTreeMap<(String, i64), Bucket>,
    /// (指标名, 标签, 单调时钟秒) → 带标签的序列这一秒合并后的值。
    labeled: BTreeMap<(String, Labels, i64), Bucket>,
    /// [`Merger::take_due`] 上一次的界限：取到哪一秒之前（单调时钟秒，不含）。
    due_before: i64,
}

impl Merger {
    /// 记录一次上报：`read_at_ms` 是从事件管道读到它时的单调时钟读数（毫秒），
    /// `agent_time_ms` 是 SDK 记录它的 Agent 时间（Unix 毫秒）。
    pub fn add(
        &mut self,
        read_at_ms: i64,
        agent_time_ms: i64,
        name: String,
        labels: Labels,
        kind: &str,
        value: f64,
    ) {
        if !value.is_finite() {
            return;
        }
        let second = read_at_ms.div_euclid(1000);
        let counter = kind == "counter";
        if labels.0.is_empty() {
            let entry = self.plain.entry((name, second));
            Bucket::merge(entry, counter, agent_time_ms, value);
        } else {
            let entry = self.labeled.entry((name, labels, second));
            Bucket::merge(entry, counter, agent_time_ms, value);
        }
    }

    /// 平时的发送时机：单调时钟读数为 `now_ms` 时已经过了宽限期的秒（早于 `now_ms` 所在秒减 [`GRACE_SECONDS`]）的点。
    /// 只在这个界限变化时（每秒一次，一到整秒就变）取出，所以每个任务每秒最多一批；
    /// 界限没变时处理到的迟到点留到下一秒再发。机器休眠后错过的秒合成一批。
    pub fn take_due(&mut self, now_ms: i64) -> Vec<MetricPoint> {
        let before = now_ms.div_euclid(1000) - GRACE_SECONDS;
        if before == self.due_before {
            return Vec::new();
        }
        self.due_before = before;
        self.take(Some(before))
    }

    /// 取出早于 `before`（单调时钟秒）的点；`None` 时取出全部。同一序列按单调时钟递增。
    pub fn take(&mut self, before: Option<i64>) -> Vec<MetricPoint> {
        let due = |second: i64| before.is_none_or(|b| second < b);
        let plain = self
            .plain
            .extract_if(.., |(_, second), _| due(*second))
            .map(|((name, second), bucket)| bucket.point(name, Labels::new(), second));
        let labeled = self
            .labeled
            .extract_if(.., |(_, _, second), _| due(*second))
            .map(|((name, labels, second), bucket)| bucket.point(name, labels, second));
        plain.chain(labeled).collect()
    }
}

/// 等待发送的指标批次（所有任务共用），点数有上限。
///
/// 批次在**入队时成形**（[`push`](MetricQueue::push)）：每个任务每秒一批，和连接正常时一样，序号也在入队时分配
/// （#1166，控制面按它回累计确认）。断线很久之后补发会多发几条小消息（以前按任务合并成一批）；换来的是序号稳定、
/// 水位没有歧义：重放的批次序号不变，不会因为出队时的合并让序号和内容对不上。
///
/// 每个占位条目和一次 `push` 一一对应（按 (task_id, attempt, seq) 找槽位，见 [`pop`](MetricQueue::pop)）：超限把某一批
/// 的点丢空时，它的槽位仍留着等对应的占位来取（有点数就发批次、只有丢弃计数就发空批次、都没有就跳过）。
/// 点数预算算的是排队中的点和已经成形（已被占位取走）但还没被确认释放的点；已形成的批次不可变，超限只从排队中的
/// 最旧批次丢点，缓冲确认释放（或不需要确认、发出即释放）时由 [`release_points`](MetricQueue::release_points) 归还。
pub struct MetricQueue {
    /// 还没被占位取走的批次槽位：任务键 → 序号 → 批次（点数可能已被超限丢空）。
    slots: HashMap<(String, u32), BTreeMap<u64, MetricBatch>>,
    /// 还没被占位取走的槽位，按入队先后排（最旧在前）：超限时从最旧的还有点数的排队批次丢点。
    order: VecDeque<((String, u32), u64)>,
    /// 排队中和已经成形但还没被确认释放的指标点数合计。
    points: usize,
    limit: usize,
    /// (task_id, attempt) → 已经分配的批次序号。
    seqs: HashMap<(String, u32), u64>,
    /// (task_id, attempt) → 还没上报的丢弃点数。
    dropped: HashMap<(String, u32), u64>,
    /// 缓冲条目满时丢掉的新批次点数：没有对应的批次和占位，先留在这里，等同一任务下一批入队或任务结束时并入
    /// `dropped`。
    refused: HashMap<(String, u32), u64>,
    /// 已经随表清理掉、没有占位条目带走的丢弃点数累计（dropped + refused），只增不减，供观测。
    #[cfg_attr(not(test), allow(dead_code))]
    discarded: u64,
    /// 正在丢弃：上一次排队（有点的批次）丢弃了点。一次写满只警告一次，放得下之后再写满才再警告。
    dropping: bool,
    /// 结果已经被最终处置的 (task_id, attempt)：等队列里没有它的批次和丢弃计数后再删序号（#1375）。
    ended: HashSet<(String, u32)>,
}

/// [`MetricQueue::push`] 的结果：入队时分配的序号，以及这次是不是开始丢弃、调用方要不要打一条警告。
pub struct Pushed {
    /// 这一批的序号（任务内从 1 开始，入队时分配；被接收的批次连续分配、不跳号）。
    pub seq: u64,
    /// 这次入队开始丢弃（队列写满，调用方应打一条警告）；持续写满期间只在第一次为 true。
    pub warn: bool,
}

impl MetricQueue {
    pub fn new(limit: usize) -> Self {
        Self {
            slots: HashMap::new(),
            order: VecDeque::new(),
            points: 0,
            limit,
            seqs: HashMap::new(),
            dropped: HashMap::new(),
            refused: HashMap::new(),
            discarded: 0,
            dropping: false,
            ended: HashSet::new(),
        }
    }

    /// 最多排队的点数。
    pub fn limit(&self) -> usize {
        self.limit
    }

    #[cfg(test)]
    pub(crate) fn table_sizes(&self) -> (usize, usize) {
        (self.seqs.len(), self.dropped.len())
    }

    /// 已经随表清理掉、没有占位条目带走的丢弃点数累计（dropped + refused）。
    #[cfg(test)]
    pub(crate) fn discarded(&self) -> u64 {
        self.discarded
    }

    /// 缓冲满时丢掉的新批次点数：不分配序号，记进这个任务的丢弃计数，随下一次发出的批次上报（#1375）。
    /// 这个任务还有排队中的批次（占位没取走的槽位）或等待上报的丢弃点数时直接并进 `dropped`；否则先放进 `refused`，
    /// 等它下一批入队或任务结束时再并入。
    pub fn drop_points(&mut self, task_id: &str, attempt: u32, points: u64) {
        if points == 0 {
            return;
        }
        let key = (task_id.to_string(), attempt);
        let target = if self.has_batch(&key) || self.dropped.contains_key(&key) {
            &mut self.dropped
        } else {
            &mut self.refused
        };
        *target.entry(key).or_default() += points;
    }

    /// 这个任务还有没被占位取走的槽位（哪怕点数已经被超限丢空）：丢弃计数可以交给它带出去。
    fn has_batch(&self, key: &(String, u32)) -> bool {
        self.slots.contains_key(key)
    }

    /// 任务的结果已经被最终处置（Ack / Nack / 放弃）：记下结束标记，序号等缓冲里引用它的条目都释放之后由
    /// [`MetricQueue::forget`] 删掉。`refused` 里的点数无条件并进 `dropped`（没有占位条目带走时由 `forget`
    /// 计进 `discarded`，任何情况下都不会少报）；还有排队中的槽位时随下一批带出去。
    pub fn task_ended(&mut self, key: &(String, u32)) {
        self.ended.insert(key.clone());
        if let Some(points) = self.refused.remove(key) {
            *self.dropped.entry(key.clone()).or_default() += points;
        }
    }

    /// 缓冲里已经没有引用这个任务的条目（任务已结束）：删掉它的序号、丢弃计数和结束标记；
    /// 还没被占位带走的 dropped / refused 点数记进 `discarded`。
    pub fn forget(&mut self, key: &(String, u32)) {
        self.seqs.remove(key);
        self.ended.remove(key);
        debug_assert!(
            !self.slots.contains_key(key),
            "任务释放时它的指标占位都已经取走槽位"
        );
        let dropped = self.dropped.remove(key).unwrap_or(0);
        let refused = self.refused.remove(key).unwrap_or(0);
        self.discarded += dropped + refused;
    }

    /// 同一任务下一批的序号（任务内从 1 开始）。
    fn next_seq(&mut self, task_id: &str, attempt: u32) -> u64 {
        let next = self.seqs.entry((task_id.to_string(), attempt)).or_insert(0);
        *next += 1;
        *next
    }

    /// 排队一批；超出上限时从最旧的排队批次丢点。返回入队时分配的序号，以及这次是不是开始丢弃、调用方应否打一条
    /// 警告：与日志队列一致，持续写满期间只在第一次丢弃时返回 true，直到又有一批不丢弃地放下。
    ///
    /// 序号在这里分配（入队即成形）：批次留在队列里等着发、断线后重放，序号都不变。已经成形（已被占位取走）的批次
    /// 不可变，超限只丢排队中的批次；它的点数仍占着预算，直到缓冲确认释放时由
    /// [`release_points`](Self::release_points) 归还。一批的点可能被整个丢空，槽位仍留着等对应的占位取走。
    pub fn push(&mut self, mut batch: MetricBatch) -> Pushed {
        let empty = batch.points.is_empty();
        let key = (batch.task_id.clone(), batch.attempt);
        if let Some(points) = self.refused.remove(&key) {
            *self.dropped.entry(key.clone()).or_default() += points;
        }
        let seq = self.next_seq(&batch.task_id, batch.attempt);
        batch.seq = seq;
        self.points += batch.points.len();
        self.order.push_back((key.clone(), seq));
        self.slots.entry(key).or_default().insert(seq, batch);
        let mut dropped = false;
        while self.points > self.limit {
            // 找最旧的还有点数的排队槽位（被丢空或已取走的跳过）。
            let Some((key, seq)) = self
                .order
                .iter()
                .find(|(key, seq)| {
                    self.slots
                        .get(key)
                        .and_then(|slots| slots.get(seq))
                        .is_some_and(|batch| !batch.points.is_empty())
                })
                .cloned()
            else {
                // 剩下在途（已成形）的批次，它们不可变，等释放归还预算。
                break;
            };
            let need = self.points - self.limit;
            let n = {
                let slot = self
                    .slots
                    .get_mut(&key)
                    .and_then(|slots| slots.get_mut(&seq))
                    .expect("order 里的槽位都在 slots 里");
                let n = need.min(slot.points.len());
                slot.points.drain(..n);
                n
            };
            self.points -= n;
            *self.dropped.entry(key).or_default() += n as u64;
            if n > 0 {
                dropped = true;
            }
        }
        if empty {
            return Pushed { seq, warn: false };
        }
        let warn = dropped && !self.dropping;
        self.dropping = dropped;
        Pushed { seq, warn }
    }

    /// 取出 (任务, 尝试, 序号) 对应的那一次 `push` 的批次，带上这个任务的丢弃计数：
    /// 有点数就正常发；点数已被丢弃但有 `dropped` 时发一批空的带 `dropped_points`（与以前没有批次时合成空批一致）；
    /// 都没有（或槽位不存在）时返回 None，占位条目跳过。槽位在这里取走；已经成形的点数要等缓冲确认释放时再
    /// [`release_points`](Self::release_points) 归还预算。
    pub fn pop(&mut self, key: &(String, u32), seq: u64) -> Option<MetricBatch> {
        self.remove_from_order(key, seq);
        let mut batch = self
            .slots
            .get_mut(key)
            .and_then(|slots| slots.remove(&seq))?;
        if self.slots.get(key).is_some_and(|slots| slots.is_empty()) {
            self.slots.remove(key);
        }
        let dropped = self.dropped.remove(key).unwrap_or_default();
        if batch.points.is_empty() && batch.dropped_points + dropped == 0 {
            return None;
        }
        batch.dropped_points += dropped;
        Some(batch)
    }

    /// 从入队顺序里拿掉一个槽位（占位取走它时）。正常按入队顺序取走，位置就在队头。
    fn remove_from_order(&mut self, key: &(String, u32), seq: u64) {
        if let Some(index) = self
            .order
            .iter()
            .position(|(entry_key, entry_seq)| entry_key == key && *entry_seq == seq)
        {
            self.order.remove(index);
        }
    }

    /// 缓冲确认释放（或不需要确认、发出即释放）了一条已成形的指标批次：把它的点数从预算里还回去。
    pub fn release_points(&mut self, points: usize) {
        debug_assert!(
            points <= self.points,
            "释放的点数不能超过已经计入预算的点数"
        );
        self.points = self.points.saturating_sub(points);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn batch(task_id: &str, n: usize) -> MetricBatch {
        batch_for(task_id, 1, n)
    }

    fn batch_for(task_id: &str, attempt: u32, n: usize) -> MetricBatch {
        MetricBatch {
            task_id: task_id.into(),
            attempt,
            seq: 0,
            points: (0..n)
                .map(|i| MetricPoint {
                    name: "m".into(),
                    time_unix_s: i as i64,
                    value: 0.0,
                    min: 0.0,
                    max: 0.0,
                    labels: Default::default(),
                    monotonic_ms: 0,
                })
                .collect(),
            dropped_points: 0,
        }
    }

    fn key(task_id: &str, attempt: u32) -> (String, u32) {
        (task_id.to_string(), attempt)
    }

    /// 模拟占位条目按入队顺序把槽位都取走、并在确认释放后归还点数预算的完整生命周期。
    fn drain(queue: &mut MetricQueue) -> (usize, u64) {
        let (mut points, mut dropped) = (0, 0);
        let order: Vec<_> = queue.order.iter().cloned().collect();
        for (key, seq) in order {
            if let Some(b) = queue.pop(&key, seq) {
                points += b.points.len();
                dropped += b.dropped_points;
                queue.release_points(b.points.len());
            }
        }
        (points, dropped)
    }

    /// 每个点的单调时钟读数（秒）。
    fn seconds(points: &[MetricPoint]) -> Vec<i64> {
        points.iter().map(|p| p.monotonic_ms / 1000).collect()
    }

    /// 一次不带标签的 gauge 上报：在单调时钟 `read_at_ms` 读到，SDK 记录的 Agent 时间是 `agent_time_ms`。
    fn gauge(merger: &mut Merger, read_at_ms: i64, agent_time_ms: i64, value: f64) {
        merger.add(
            read_at_ms,
            agent_time_ms,
            "m".into(),
            Labels::new(),
            "gauge",
            value,
        );
    }

    /// Agent 时间比单调时钟读数多这么多毫秒（任意取的：两者没有关系）。
    const AGENT_AHEAD_MS: i64 = 1_800_000_000_000;

    #[test]
    fn a_second_is_due_as_soon_as_its_grace_ends() {
        let mut merger = Merger::default();
        gauge(&mut merger, 100_200, AGENT_AHEAD_MS + 100_200, 1.0);
        gauge(&mut merger, 100_900, AGENT_AHEAD_MS + 100_900, 2.0);
        gauge(&mut merger, 101_500, AGENT_AHEAD_MS + 101_500, 3.0);
        // 第 100 秒在 101.000 结束，再过一秒宽限：102.000 之前不发，一到 102.000 就发，下一秒的点留下。
        assert!(merger.take_due(101_999).is_empty());
        let due = merger.take_due(102_000);
        assert_eq!(seconds(&due), [100]);
        assert_eq!((due[0].value, due[0].min, due[0].max), (2.0, 1.0, 2.0));
        assert_eq!(due[0].monotonic_ms, 100_000, "带这一秒起点的读数");
        assert_eq!(seconds(&merger.take_due(103_050)), [101]);
    }

    #[test]
    fn at_most_one_batch_per_second_even_when_late_points_arrive() {
        let mut merger = Merger::default();
        gauge(&mut merger, 100_500, 0, 1.0);
        assert_eq!(seconds(&merger.take_due(102_100)), [100]);
        // 同一秒里又处理到更早的秒（迟到）和刚结束的秒的点：留到下一秒再发，这一秒不发第二批。
        gauge(&mut merger, 100_999, 0, 2.0);
        gauge(&mut merger, 101_300, 0, 3.0);
        assert!(merger.take_due(102_200).is_empty());
        assert!(merger.take_due(102_999).is_empty());
        assert_eq!(seconds(&merger.take_due(103_000)), [100, 101]);
        assert!(merger.take_due(103_900).is_empty());
    }

    #[test]
    fn a_report_read_at_the_end_of_a_second_but_handled_late_is_merged_into_that_second() {
        let mut merger = Merger::default();
        gauge(&mut merger, 100_200, 0, 1.0);
        // 第 100 秒已经过完（宽限期内）：这时才处理到第 100 秒最后时刻读到的值，仍并入第 100 秒。
        assert!(merger.take_due(101_050).is_empty());
        gauge(&mut merger, 100_999, 0, 5.0);
        let due = merger.take_due(102_000);
        assert_eq!(seconds(&due), [100]);
        assert_eq!((due[0].value, due[0].min, due[0].max), (5.0, 1.0, 5.0));
    }

    #[test]
    fn the_agent_time_of_a_point_is_that_of_the_last_report_in_its_second() {
        let mut merger = Merger::default();
        gauge(&mut merger, 100_100, AGENT_AHEAD_MS + 99_950, 1.0);
        gauge(&mut merger, 100_800, AGENT_AHEAD_MS + 100_750, 2.0);
        let points = merger.take(None);
        assert_eq!(points.len(), 1);
        assert_eq!(points[0].time_unix_s, (AGENT_AHEAD_MS + 100_750) / 1000);
    }

    #[test]
    fn when_the_agent_time_steps_back_no_point_is_lost_or_merged_into_the_wrong_second() {
        let mut merger = Merger::default();
        // 每秒一次上报；第 102 秒起 Agent 时间往回拨了一小时，之后又回到与之前重合的时间。
        let hour = 3_600_000;
        gauge(&mut merger, 100_500, AGENT_AHEAD_MS + 100_400, 1.0);
        gauge(&mut merger, 101_500, AGENT_AHEAD_MS + 101_400, 2.0);
        gauge(&mut merger, 102_500, AGENT_AHEAD_MS + 102_400 - hour, 3.0);
        gauge(&mut merger, 103_500, AGENT_AHEAD_MS + 103_400 - hour, 4.0);
        // 拨回到与第 100 秒那个点相同的 Agent 时间：仍是单独的一个点。
        gauge(&mut merger, 104_500, AGENT_AHEAD_MS + 100_400, 5.0);
        assert_eq!(seconds(&merger.take_due(104_000)), [100, 101, 102]);
        let rest = merger.take(None);
        assert_eq!(seconds(&rest), [103, 104]);
        assert_eq!(
            rest.iter()
                .map(|p| (p.time_unix_s, p.value))
                .collect::<Vec<_>>(),
            [
                ((AGENT_AHEAD_MS + 103_400 - hour) / 1000, 4.0),
                ((AGENT_AHEAD_MS + 100_400) / 1000, 5.0),
            ]
        );
    }

    #[test]
    fn when_the_agent_time_jumps_within_a_second_the_reports_still_merge_into_one_point() {
        let mut merger = Merger::default();
        // 同一个单调时钟秒里，Agent 时间往前跳了 613 天：还是一个点，带最后一次上报的 Agent 时间。
        let days_613 = 613 * 86_400_000;
        gauge(&mut merger, 100_100, AGENT_AHEAD_MS + 100_100, 1.0);
        gauge(
            &mut merger,
            100_600,
            AGENT_AHEAD_MS + 100_600 + days_613,
            9.0,
        );
        let points = merger.take(None);
        assert_eq!(points.len(), 1);
        assert_eq!(
            (points[0].value, points[0].min, points[0].max),
            (9.0, 1.0, 9.0)
        );
        assert_eq!(
            points[0].time_unix_s,
            (AGENT_AHEAD_MS + 100_600 + days_613) / 1000
        );
    }

    #[test]
    fn after_the_machine_sleeps_the_missed_seconds_go_out_in_one_batch() {
        let mut merger = Merger::default();
        for s in 100..105 {
            gauge(&mut merger, s * 1000 + 500, 0, s as f64);
        }
        assert_eq!(seconds(&merger.take_due(102_000)), [100]);
        // 休眠后单调时钟（含休眠的时间）前跳：错过的秒合成一批，之后这一秒不再发。
        assert_eq!(seconds(&merger.take_due(200_000)), [101, 102, 103, 104]);
        assert!(merger.take_due(200_900).is_empty());
    }

    fn labels_of(json: &str) -> Labels {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn labels_in_any_order_are_the_same_series_and_a_repeated_key_keeps_its_last_value() {
        let mut merger = Merger::default();
        let a = r#"{"pid":"1","name":"a"}"#;
        merger.add(100_100, 0, "cpu".into(), labels_of(a), "gauge", 1.0);
        merger.add(
            100_200,
            0,
            "cpu".into(),
            labels_of(r#"{"name":"a","pid":"1"}"#),
            "gauge",
            3.0,
        );
        merger.add(
            100_300,
            0,
            "cpu".into(),
            labels_of(r#"{"name":"b","pid":"1","name":"a"}"#),
            "gauge",
            2.0,
        );
        merger.add(
            100_400,
            0,
            "cpu".into(),
            labels_of(r#"{"pid":"2","name":"a"}"#),
            "gauge",
            5.0,
        );
        merger.add(100_500, 0, "cpu".into(), Labels::default(), "gauge", 7.0);
        let points = merger.take(None);
        // 每个点：排好序的「键=值」、值、最小值、最大值。
        let series: Vec<(String, [f64; 3])> = points
            .iter()
            .map(|p| {
                let mut labels: Vec<String> =
                    p.labels.iter().map(|(k, v)| format!("{k}={v}")).collect();
                labels.sort();
                (labels.join(","), [p.value, p.min, p.max])
            })
            .collect();
        assert_eq!(
            series,
            [
                ("".to_owned(), [7.0, 7.0, 7.0]),
                ("name=a,pid=1".to_owned(), [2.0, 1.0, 3.0]),
                ("name=a,pid=2".to_owned(), [5.0, 5.0, 5.0]),
            ]
        );
    }

    #[test]
    fn repeated_overflow_warns_only_once_and_still_counts_dropped_points() {
        let mut queue = MetricQueue::new(10);
        assert!(!queue.push(batch("t", 10)).warn);
        let warnings = (0..5).filter(|_| queue.push(batch("t", 3)).warn).count();
        assert_eq!(warnings, 1);
        assert_eq!(drain(&mut queue), (10, 15));
    }

    #[test]
    fn overflow_warns_again_after_the_queue_has_recovered() {
        let mut queue = MetricQueue::new(10);
        assert!(queue.push(batch("t", 12)).warn);
        assert!(!queue.push(batch("t", 2)).warn);
        // 重连后排空，再写入不超限：恢复；之后再写满可以再打一次。
        drain(&mut queue);
        assert!(!queue.push(batch("t", 4)).warn);
        assert!(queue.push(batch("t", 8)).warn);
        assert!(!queue.push(batch("t", 1)).warn);
        assert_eq!(drain(&mut queue), (10, 3));
    }

    /// 入队即成形（#1166）：同一任务的批次不会在出队时合并，序号在入队时按顺序从 1 连续分配，
    /// 排队多久、重放几次序号都不变——水位没有空洞，也都对得上内容。
    #[test]
    fn batches_form_when_queued_and_their_sequence_has_no_gaps() {
        let mut queue = MetricQueue::new(1_000);
        for _ in 0..3 {
            assert!(!queue.push(batch("t", 2)).warn);
        }
        assert!(!queue.push(batch("other", 1)).warn);
        let order: Vec<_> = queue.order.iter().cloned().collect();
        let popped: Vec<(String, u64, usize)> = order
            .iter()
            .filter_map(|(key, seq)| {
                let b = queue.pop(key, *seq)?;
                queue.release_points(b.points.len());
                Some((b.task_id, b.seq, b.points.len()))
            })
            .collect();
        assert_eq!(
            popped,
            [
                ("t".to_owned(), 1, 2),
                ("t".to_owned(), 2, 2),
                ("t".to_owned(), 3, 2),
                ("other".to_owned(), 1, 1),
            ],
            "一批就是入队时的那一批（不合并），序号连续"
        );
    }

    /// #1382：缓冲满时被拒收的点数先记进 `refused`（不占序号），同一任务下一批入队时并进 `dropped` 随它上报。
    #[test]
    fn refused_points_are_carried_by_the_next_batch_of_the_same_task() {
        let mut queue = MetricQueue::new(100);
        queue.drop_points("t", 1, 5);
        let pushed = queue.push(batch("t", 2));
        assert_eq!((pushed.seq, pushed.warn), (1, false));
        let b = queue.pop(&key("t", 1), 1).expect("有点数的批次");
        assert_eq!(b.seq, 1);
        assert_eq!(b.points.len(), 2);
        assert_eq!(b.dropped_points, 5, "refused 被这一批带走");
        assert_eq!(queue.table_sizes(), (1, 0));
        assert!(queue.pop(&key("t", 1), 1).is_none(), "槽位已经取走");
        assert_eq!(queue.discarded(), 0);
    }

    /// #1382：`task_ended` 无条件把 `refused` 并进 `dropped`（即使此刻没有它的排队槽位），
    /// 之后弹出的批次会带上；没有任何批次带走时由 `forget` 计进 `discarded`。
    #[test]
    fn task_ended_moves_refused_points_into_dropped_and_the_next_batch_carries_them() {
        let mut queue = MetricQueue::new(10);
        queue.drop_points("t", 1, 5);
        assert_eq!(queue.table_sizes(), (0, 0), "refused 不进表");
        queue.task_ended(&key("t", 1));
        // 无条件合并进 dropped。
        assert_eq!(queue.table_sizes(), (0, 1));
        let pushed = queue.push(batch("t", 2));
        assert_eq!(pushed.seq, 1);
        let b = queue.pop(&key("t", 1), 1).expect("有点数的批次");
        assert_eq!(
            b.dropped_points, 5,
            "task_ended 后的下一批带上 refused 点数"
        );
        assert_eq!(b.points.len(), 2);
        assert_eq!(queue.table_sizes(), (1, 0));
        queue.release_points(b.points.len());
        queue.forget(&key("t", 1));
        assert_eq!(queue.table_sizes(), (0, 0));
        assert_eq!(queue.discarded(), 0, "已经被批次带走的不再算 discarded");
    }

    /// #1382：没有占位条目带走的 `dropped` / `refused` 在 `forget` 时计入 `discarded`，表清空；重复 forget 不重复计。
    #[test]
    fn discarded_counts_dropped_and_refused_points_left_when_the_task_is_forgotten() {
        let mut queue = MetricQueue::new(10);
        // 只有 refused：没入队就结束了。
        queue.drop_points("a", 1, 3);
        queue.forget(&key("a", 1));
        assert_eq!(queue.discarded(), 3);
        assert_eq!(queue.table_sizes(), (0, 0));
        // 先 task_ended 把 refused 并进 dropped，再由 forget 计入。
        queue.drop_points("b", 2, 2);
        queue.task_ended(&key("b", 2));
        assert_eq!(queue.table_sizes(), (0, 1));
        queue.forget(&key("b", 2));
        assert_eq!(queue.discarded(), 5);
        assert_eq!(queue.table_sizes(), (0, 0));
        // 重复 forget 不会重复计数。
        queue.forget(&key("b", 2));
        queue.forget(&key("a", 1));
        assert_eq!(queue.discarded(), 5);
        assert_eq!(queue.table_sizes(), (0, 0));
    }

    /// #1382：已经成形（被占位取走但还没确认释放）的批次点数仍占着预算；释放归还后新批次才重新放得下。
    #[test]
    fn points_budget_counts_formed_batches_until_released() {
        let mut queue = MetricQueue::new(10);
        let pushed = queue.push(batch("t", 6));
        assert_eq!(pushed.seq, 1);
        assert!(!pushed.warn);
        let first = queue.pop(&key("t", 1), 1).expect("第一批");
        assert_eq!(first.points.len(), 6);
        // 第一批还在途（没确认释放），它的 6 点仍占预算：再入队 6 点会超限，新批次被丢 2 点。
        let pushed = queue.push(batch("t", 6));
        assert_eq!(pushed.seq, 2);
        assert!(pushed.warn);
        let second = queue.pop(&key("t", 1), 2).expect("第二批");
        assert_eq!(second.points.len(), 4);
        assert_eq!(second.dropped_points, 2);
        // 释放第一批后预算归还 6 点，再入队 6 点恰好放下、不再丢。
        queue.release_points(first.points.len());
        let pushed = queue.push(batch("t", 6));
        assert_eq!(pushed.seq, 3);
        assert!(!pushed.warn);
        let third = queue.pop(&key("t", 1), 3).expect("第三批");
        assert_eq!(third.points.len(), 6);
        assert_eq!(third.dropped_points, 0);
        queue.release_points(second.points.len());
        queue.release_points(third.points.len());
        assert_eq!(queue.points, 0);
        queue.forget(&key("t", 1));
        assert_eq!(queue.table_sizes(), (0, 0));
        assert_eq!(queue.discarded(), 0);
    }

    /// #1382：槽位按 (task_id, attempt, seq) 记录；小上限下多任务/多 attempt 的批次被丢空后，
    /// 每个占位拿回自己那一次 push 的槽位，dropped 归属正确，不会把别的任务的批次分配给这个占位。
    #[test]
    fn placeholders_get_their_own_slots_across_tasks_and_attempts_after_overflow() {
        let mut queue = MetricQueue::new(2);
        let a1_1 = queue.push(batch_for("a", 1, 2));
        let a1_2 = queue.push(batch_for("a", 1, 2));
        let a2_1 = queue.push(batch_for("a", 2, 2));
        let b1_1 = queue.push(batch_for("b", 1, 2));
        assert_eq!(
            (a1_1.seq, a1_2.seq, a2_1.seq, b1_1.seq),
            (1, 2, 1, 1),
            "序号按 (task_id, attempt) 从 1 递增、被接收的批次不跳号"
        );
        assert_eq!(queue.points, 2);
        // 按占位条目的入队顺序取：a@1#1、a@1#2、a@2#1、b@1#1。
        let b = queue
            .pop(&key("a", 1), 1)
            .expect("a@1#1 发空批次带 dropped");
        assert_eq!(
            (
                b.task_id.as_str(),
                b.attempt,
                b.seq,
                b.points.len(),
                b.dropped_points
            ),
            ("a", 1, 1, 0, 4)
        );
        assert!(
            queue.pop(&key("a", 1), 2).is_none(),
            "a@1#2 既没点数也没 dropped，占位跳过"
        );
        let b = queue
            .pop(&key("a", 2), 1)
            .expect("a@2#1 发空批次带 dropped");
        assert_eq!(
            (
                b.task_id.as_str(),
                b.attempt,
                b.seq,
                b.points.len(),
                b.dropped_points
            ),
            ("a", 2, 1, 0, 2)
        );
        let b = queue.pop(&key("b", 1), 1).expect("b@1#1 的点数还在");
        assert_eq!(
            (
                b.task_id.as_str(),
                b.attempt,
                b.seq,
                b.points.len(),
                b.dropped_points
            ),
            ("b", 1, 1, 2, 0)
        );
        queue.release_points(b.points.len());
        assert_eq!(queue.points, 0);
        queue.forget(&key("a", 1));
        queue.forget(&key("a", 2));
        queue.forget(&key("b", 1));
        assert_eq!(queue.table_sizes(), (0, 0));
        assert_eq!(queue.discarded(), 0, "丢弃的点数都被各自的占位带走了");
    }
}
