#![cfg(test)]

use tokio::time::Instant;

use super::forwarder::Latest;
use super::*;

#[test]
fn the_first_value_is_due_at_once_later_ones_wait_for_the_interval_and_the_last_is_always_due() {
    let mut latest = Latest::default();
    assert_eq!(latest.take_due(false), None::<u32>, "没有值时什么也不发");
    latest.set(1);
    latest.set(2);
    assert_eq!(
        latest.take_due(false),
        Some(2),
        "第一份不等间隔，发的是最新的一份"
    );
    latest.set(3);
    assert_eq!(latest.take_due(false), None, "距上一次不满间隔：不发");
    latest.set(4);
    assert_eq!(latest.take_due(true), Some(4), "任务结束时不受间隔限制");
    latest.set(5);
    latest.sent_at = Some(Instant::now() - LATEST_INTERVAL);
    assert_eq!(latest.take_due(false), Some(5), "满了间隔：发最新的一份");
    assert_eq!(latest.take_due(true), None, "发过的不再发");
}
