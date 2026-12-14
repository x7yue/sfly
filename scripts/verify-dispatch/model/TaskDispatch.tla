---------------------------- MODULE TaskDispatch ----------------------------
(***************************************************************************)
(* 控制面与 Agent 之间的任务派发、心跳续约、租约过期重试、断线重连协议。     *)
(* 一个 Agent、一个包节点（retries = MaxAttempt - 1），每次尝试是一个任务行。 *)
(* 每个动作的注释写明它对应的代码；动作内部的更新在代码里是同一个事务/同一   *)
(* 段持锁代码，所以建模成一步。                                             *)
(*                                                                         *)
(* 时间不建模，用两个开关表达时序假设：                                      *)
(*   LateHeartbeats = FALSE：连接正常时租约不会过期（心跳总能在 30 秒租约内   *)
(*                   被控制面处理）；断线期间租约照常过期。                  *)
(*   PromptDelivery = TRUE：两边都在一个心跳间隔（10 秒）内处理完对方的消息： *)
(*                   Agent 手上还有没处理的控制面消息、或上一次心跳控制面还没 *)
(*                   处理时，不会发下一次心跳。                              *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS MaxAttempt, Slots, LateHeartbeats, PromptDelivery, MaxInFlight

Attempts == 1..MaxAttempt
\* packages/schema/src/http/runs.ts ON_AGENT_STATUSES
OnAgent == {"dispatched", "running"}

VARIABLES
    cp,          \* 控制面 tasks 行的 status（按 attempt）
    suspects,    \* dispatch-protocol.ts MissedHeartbeats：上一次心跳没上报的尝试
    conn,        \* "down" | "hello"（Agent 已发 Hello）| "welcome"（控制面已处理 onOnline、发出 Welcome；Agent 在准备环境）| "up"（Agent 进入 serve 循环）
    ready,       \* 控制面这条连接已收到 Welcome 之后的第一次心跳（agent-hub.ts 连接阶段 ready）：只有这时才派发
    toCP,        \* Agent -> 控制面 的 gRPC 流（TaskStarted / TaskResult / Heartbeat）
    toAgent,     \* 控制面 -> Agent 的 gRPC 流（Assign / Cancel / Ack）
    ag,          \* Agent 上每次尝试：none | held（台账里执行中，安装/准备中）| started（执行器已启动）| done（run_task 已结束，执行器启动过）| doneUnstarted（run_task 已结束，执行器没启动过：安装失败等）
    stopSig,     \* Agent 已对它调用 Ledger::cancel（被告知停止）的尝试
    chan,        \* 台账里结果待发（已交出、还没发出）的结果 <<attempt, ok>>
    unacked,     \* 台账里待 Ack（已上报，或重连时收下等着重发）的结果 <<attempt, ok>>
    abandoned,   \* 控制面在 Welcome 中放弃、还在执行的尝试：结束时结果直接丢弃
    hello,       \* 最近一次 Hello 的 running_tasks
    welcome,     \* 最近一次 Welcome 里放弃（ABANDON）的尝试
    okFinished,  \* 真的在 Agent 上成功执行完的尝试（只用于检查）
    rel,         \* engine/released.ts（#505）：leased 派发过的（tasks.lease_expires_at 不为空）、told 在 Welcome 里放弃过的（abandoned_at）、
                 \* released 已离开 Agent 之手的（released_at）
    lostPreparing, \* 只用于检查（#1020）：Agent 准备环境期间（控制面已发 Welcome、还没收到第一次心跳）因租约过期判丢的尝试
    dropped      \* 只用于检查（#1231）：Agent 丢掉、不再重发的结果（收到 Nack，或重发次数到了上限）

vars == <<cp, suspects, conn, ready, toCP, toAgent, ag, stopSig, chan, unacked,
          abandoned, hello, welcome, okFinished, rel, lostPreparing, dropped>>

AttemptsOf(R) == {r[1] : r \in R}
Holding == {b \in Attempts : ag[b] \in {"held", "started"}}
StartedOnAgent == {b \in Attempts : ag[b] = "started"}
\* agent/src/ledger.rs Ledger::held：手上的任务就是台账里的全部，不论在哪个阶段：执行中的（安装中的和执行器
\* 已启动的）、结果已交出还没发出的（chan）、结果还没收到 Ack 的（unacked）。Hello 和每次心跳都按它列出。
Hand == Holding \cup AttemptsOf(chan) \cup AttemptsOf(unacked)
\* 心跳和 Hello 里的 started：agent/src/ledger.rs State::on_hand 按真实的值报。执行中的看执行器现在启动了没有（Running::started），
\* 已经结束、结果还在台账里的（chan、unacked）看结束时启动过没有（Finished::started）：没启动就结束的（done 变成 doneUnstarted）报 false。
StartedHand(S) == StartedOnAgent \cup (S \cap {b \in Attempts : ag[b] = "done"})
HandStarted == StartedHand(AttemptsOf(chan) \cup AttemptsOf(unacked))

\* engine.ts #failTask：任务 failed；可重试时在同一个 Agent 上排队 attempt + 1。
\* 所有失败（node_error / timeout / agent_lost）都按 retries 重试。
FailAll(f, L) ==
    [b \in Attempts |->
        IF b \in L THEN "failed"
        ELSE IF b > 1 /\ (b - 1) \in L /\ f[b] = "none" THEN "queued"
        ELSE f[b]]

\* dispatch-protocol.ts #started：只把 dispatched 的当前尝试改成 running。
MarkStarted(f, S) ==
    [b \in Attempts |-> IF b \in S /\ f[b] = "dispatched" THEN "running" ELSE f[b]]

RECURSIVE ResultMsgs(_)
ResultMsgs(S) ==
    IF S = {} THEN <<>>
    ELSE LET r == CHOOSE x \in S : TRUE
         IN <<[type |-> "result", a |-> r[1], ok |-> r[2]]>> \o ResultMsgs(S \ {r})

Init ==
    /\ cp = [b \in Attempts |-> IF b = 1 THEN "queued" ELSE "none"]
    /\ suspects = {}
    /\ conn = "down"
    /\ ready = FALSE
    /\ toCP = <<>>
    /\ toAgent = <<>>
    /\ ag = [b \in Attempts |-> "none"]
    /\ stopSig = {}
    /\ chan = {}
    /\ unacked = {}
    /\ abandoned = {}
    /\ hello = [held |-> {}, started |-> {}]
    /\ welcome = {}
    /\ okFinished = {}
    /\ rel = [leased |-> {}, told |-> {}, released |-> {}]
    /\ lostPreparing = {}
    /\ dropped = {}

CPConnected == conn \in {"welcome", "up"}

(* ------------------------------ 控制面 --------------------------------- *)

\* dispatch-protocol.ts dispatch + #prepareAssign：Agent 在线并已准备好环境（AgentConnection.ready）、ON_AGENT 数小于 slots 时派发排队任务。
Dispatch(a) ==
    /\ CPConnected
    /\ ready
    /\ cp[a] = "queued"
    /\ Cardinality({b \in Attempts : cp[b] \in OnAgent}) < Slots
    /\ cp' = [cp EXCEPT ![a] = "dispatched"]
    /\ toAgent' = Append(toAgent, [type |-> "assign", a |-> a])
    /\ rel' = [rel EXCEPT !.leased = @ \cup {a}]
    /\ UNCHANGED <<suspects, conn, ready, toCP, ag, stopSig, chan, unacked, abandoned,
                   hello, welcome, okFinished, lostPreparing, dropped>>

\* dispatch-protocol.ts onMessage：started -> #started；result -> #applyResult 后回 Ack；
\* heartbeat -> #heartbeat（dispatch-protocol.ts renewHeld 带 suspects，再按 started 补记 running），
\* 并把连接记为已准备好（AgentConnection.heartbeat；第一次时 #step 提交后为这台 Agent 派发，即之后的 Dispatch）。
\* agent_lost 的尝试由 dispatch-protocol.ts agentLost 记下强制取消，engine.ts #step 在事务提交后、dispatch 之前发出。
CPRecv ==
    /\ CPConnected
    /\ toCP # <<>>
    /\ LET m == Head(toCP) IN
        /\ toCP' = Tail(toCP)
        /\ CASE m.type = "started" ->
                    /\ cp' = MarkStarted(cp, {m.a})
                    /\ UNCHANGED <<suspects, ready, toAgent, rel, lostPreparing, dropped>>
             [] m.type = "result" ->
                    \* #applyResult：只接受 attempt 一致、状态在 ON_AGENT、派给这个 Agent 的那次尝试。
                    /\ cp' = IF cp[m.a] \notin OnAgent THEN cp
                             ELSE IF m.ok THEN [cp EXCEPT ![m.a] = "success"]
                             ELSE FailAll(cp, {m.a})
                    /\ toAgent' = Append(toAgent, [type |-> "ack", a |-> m.a])
                    \* released.ts acked：Ack 了的尝试离手（被接受的和被忽略的都算）。
                    /\ rel' = [rel EXCEPT !.released = @ \cup {m.a}]
                    /\ UNCHANGED <<suspects, ready, lostPreparing, dropped>>
             [] m.type = "hb" ->
                    LET mine    == {b \in Attempts : cp[b] \in OnAgent}
                        missing == mine \ m.held
                        lost    == missing \cap suspects
                    IN /\ suspects' = missing
                       /\ ready' = TRUE
                       /\ cp' = MarkStarted(FailAll(cp, lost), m.started)
                       /\ toAgent' = IF lost = {} THEN toAgent
                                     ELSE Append(toAgent, [type |-> "cancel", as |-> lost])
                       \* released.ts heartbeat：放弃过、这次心跳里没有列出的尝试离手。
                       /\ rel' = [rel EXCEPT !.released = @ \cup (rel.told \ m.held)]
    /\ UNCHANGED <<conn, ag, stopSig, chan, unacked, abandoned, hello, welcome, okFinished, lostPreparing, dropped>>

\* dispatch-protocol.ts onMessage 的 result 分支 catch 里兜底的 catch（#1231）：结果写不进数据库、连以失败记下也写不进去。
\* 永久拒绝（同样的结果每次都会被拒绝；分类在 engine/result-rejection.ts classifyResultError）才回 Nack：这次尝试没有落定
\*（cp 不变、不进 released），Agent 收到后把这条结果从台账删掉、不再重发（AgentRecv 的 nack）；控制面之后靠心跳里少了它
\* 判 agent_lost，按 retries 重跑。暂时的拒绝不在这里：照常抛出、关流，Agent 重连后重发，就是 Disconnect，重发的次数由
\* AgentWelcome 的 giveUp 封顶。控制面的数据库错误分类不建模，这里只表达「永久」这一支的效果：结果被拒、Agent 丢掉它。
CPNack ==
    /\ CPConnected
    /\ toCP # <<>>
    /\ Head(toCP).type = "result"
    /\ cp[Head(toCP).a] \in OnAgent
    /\ LET m == Head(toCP)
       IN /\ toCP' = Tail(toCP)
          /\ toAgent' = Append(toAgent, [type |-> "nack", a |-> m.a])
    /\ UNCHANGED <<cp, suspects, conn, ready, ag, stopSig, chan, unacked, abandoned,
                   hello, welcome, okFinished, rel, lostPreparing, dropped>>

\* dispatch-protocol.ts onMessage：TaskStarted、心跳这一条没有处理（这一条消息没有发生，流不关闭，Agent 不重发）：
\* 控制面取走队首的这条非结果消息，什么也不改。结果消息没有处理时流关闭、Agent 重发，就是 Disconnect。
CPDropNonResult ==
    /\ CPConnected
    /\ toCP # <<>>
    /\ Head(toCP).type # "result"
    /\ toCP' = Tail(toCP)
    /\ UNCHANGED <<cp, suspects, conn, ready, toAgent, ag, stopSig, chan, unacked, abandoned,
                   hello, welcome, okFinished, rel, lostPreparing, dropped>>

\* dispatch-protocol.ts expireTasks：租约过期的 ON_AGENT 任务以 agent_lost 失败（按 retries 派回同一个 Agent）。
\* 断线期间没有心跳，租约会过期；连接正常时只有心跳迟到才会过期（LateHeartbeats）。Agent 准备环境期间（控制面已发 Welcome、
\* 还没收到第一次心跳：CPConnected /\ ~ready）不发心跳，准备多久不受心跳时序的约束：expireTasks 跳过这台 Agent 手上的任务，
\* 等第一次心跳续约（#1020；之前这期间租约照样过期，NoLeaseExpiryWhilePreparing 抓到）。
\* agentLost 同时记下强制取消，#step 提交后经 #sendCancel 发出；#sendCancel 只发给已推送 Welcome 的连接
\*（agent-hub.ts connection），没有这样的连接时什么也不发，重连后由 Welcome 的 ABANDON 停掉。
LeaseExpire(a) ==
    /\ cp[a] \in OnAgent
    /\ ~CPConnected \/ (LateHeartbeats /\ ready)
    /\ cp' = FailAll(cp, {a})
    /\ toAgent' = IF CPConnected THEN Append(toAgent, [type |-> "cancel", as |-> {a}]) ELSE toAgent
    /\ rel' = rel  \* 租约过期不算离手：Agent 之后可能重连补报
    /\ lostPreparing' = IF CPConnected /\ ~ready THEN lostPreparing \cup {a} ELSE lostPreparing
    /\ UNCHANGED <<suspects, conn, ready, toCP, ag, stopSig, chan, unacked, abandoned,
                   hello, welcome, okFinished, dropped>>

\* dispatch-protocol.ts onOnline：Hello 里上报的尝试，控制面仍在等的继续、否则放弃；
\* 控制面认为在这个 Agent 上、Hello 里没有的立即 agent_lost；清空 suspects；发 Welcome。
\* 这时连接还没推送 Welcome，agentLost 记下的取消不会发出（Agent 也不持有这些尝试）。
\* 发出 Welcome 后连接在准备环境（AgentConnection.welcome），不派发（ready 仍为 FALSE）。
CPOnline ==
    /\ conn = "hello"
    /\ LET mine == {b \in Attempts : cp[b] \in OnAgent}
           lost == mine \ hello.held
           abandon == {b \in hello.held : cp[b] \notin OnAgent}
       IN /\ welcome' = abandon
          /\ cp' = MarkStarted(FailAll(cp, lost), hello.started)
          \* released.ts hello：放弃的记下 told；派发过、Hello 里没有列出的离手（Agent 手上没有它）。
          /\ rel' = [rel EXCEPT !.told = @ \cup abandon,
                                 !.released = @ \cup (rel.leased \ hello.held)]
    /\ suspects' = {}
    /\ conn' = "welcome"
    /\ UNCHANGED <<ready, toCP, toAgent, ag, stopSig, chan, unacked, abandoned, hello, okFinished, lostPreparing, dropped>>

(* ------------------------------- 网络 ---------------------------------- *)

\* gRPC 流断开：两个方向在途的消息都丢失；Agent 保留 unacked，控制面保留任务行。
\* 「已准备好」跟着连接走，断开就没了（下次连接是新的 AgentConnection）。
Disconnect ==
    /\ conn # "down"
    /\ conn' = "down"
    /\ ready' = FALSE
    /\ toCP' = <<>>
    /\ toAgent' = <<>>
    /\ UNCHANGED <<cp, suspects, ag, stopSig, chan, unacked, abandoned, hello, welcome, okFinished, rel, lostPreparing, dropped>>

(* ------------------------------- Agent --------------------------------- *)

\* main_loop.rs run() 循环：Ledger::hello 在一次持锁里把结果待发的结果收为待 Ack（随后重发），列出手上的任务，
\* 作为 Hello 的 running_tasks 连接控制面。被放弃的任务的结果在 AgentFinish 时已经丢弃，不会在这里。
AgentConnect ==
    /\ conn = "down"
    /\ unacked' = unacked \cup chan
    /\ chan' = {}
    /\ hello' = [held    |-> Hand,
                 started |-> HandStarted]
    /\ conn' = "hello"
    /\ UNCHANGED <<cp, suspects, ready, toCP, toAgent, ag, stopSig, abandoned, welcome, okFinished, rel, lostPreparing, dropped>>

\* main_loop.rs run()：准备好环境后处理 Welcome 的 ABANDON（Ledger::abandon：结果没 Ack 的直接删掉；还在执行的 force
\* 取消并记入 abandoned；结果已交出还没发出的不动，照常发出），然后进入 serve()：先重发待 Ack 的结果（Ledger::resend），
\* 再立即发一次心跳（Ledger::held），不等心跳周期。控制面处理这次心跳后才派发（#219）。
\* Ledger::resend 每发一次就加一次计数，到了 MAX_RESULT_SENDS（10）还没 Ack 的从台账删掉、不再重发（#1231）：控制面之后
\* 靠心跳里少了它判 agent_lost，按 retries 重跑。模型里不数次数：每次重连，任何一条要重发的结果都可能已经到上限，
\* 所以 giveUp 取「要重发的结果」的任意子集，giveUp = {} 就是这次都没到上限、全部照常重发。这是真实行为的全部可能
\*（上界），性质对它成立也就对真实行为成立。
AgentWelcome ==
    /\ conn = "welcome"
    /\ LET abandonedResults == {r \in unacked : r[1] \in welcome}
           kill    == {b \in welcome : b \notin AttemptsOf(unacked) /\ b \in Holding}
       IN \E giveUp \in SUBSET (unacked \ abandonedResults) :
          LET rest == (unacked \ abandonedResults) \ giveUp
          IN /\ unacked' = rest
             /\ dropped' = dropped \cup AttemptsOf(giveUp)
             /\ stopSig' = stopSig \cup kill
             /\ abandoned' = abandoned \cup kill
             /\ toCP' = toCP \o ResultMsgs(rest)
                        \o <<[type    |-> "hb",
                              held    |-> Holding \cup AttemptsOf(chan) \cup AttemptsOf(rest),
                              started |-> StartedHand(AttemptsOf(chan) \cup AttemptsOf(rest))]>>
    /\ conn' = "up"
    /\ UNCHANGED <<cp, suspects, ready, toAgent, ag, chan, hello, welcome, okFinished, rel, lostPreparing>>

\* serve.rs serve()：Assign -> Ledger::accept（进台账成为执行中，不检查槽位）并 spawn run_task；
\* Cancel -> Ledger::cancel（不在执行中的忽略；被杀的尝试照常上报结果）；Ack -> Ledger::ack（只对待 Ack 的结果生效，从台账删除）。
AgentRecv ==
    /\ conn = "up"
    /\ toAgent # <<>>
    /\ LET m == Head(toAgent) IN
        /\ toAgent' = Tail(toAgent)
        /\ CASE m.type = "assign" ->
                    /\ ag' = [ag EXCEPT ![m.a] = "held"]
                    /\ UNCHANGED <<unacked, stopSig, lostPreparing, dropped>>
             [] m.type = "cancel" ->
                    /\ stopSig' = stopSig \cup (m.as \cap Holding)
                    /\ UNCHANGED <<ag, unacked, lostPreparing, dropped>>
             [] m.type = "ack" ->
                    /\ unacked' = {r \in unacked : r[1] # m.a}
                    /\ UNCHANGED <<ag, stopSig, lostPreparing, dropped>>
             [] m.type = "nack" ->
                    \* serve.rs 的 Nack 分支：Ledger::nack 只对待 Ack 的结果生效，从台账删掉；之后重连不再重发。
                    /\ unacked' = {r \in unacked : r[1] # m.a}
                    /\ dropped' = dropped \cup {m.a}
                    /\ UNCHANGED <<ag, stopSig, lostPreparing>>
    /\ UNCHANGED <<cp, suspects, conn, ready, toCP, chan, abandoned, hello, welcome, okFinished, rel, lostPreparing>>

\* runtime.rs run_task -> start_task 成功、executor.rs 发出 TaskStarted（断线时丢失，靠心跳的 started 补记）。
AgentStart(a) ==
    /\ ag[a] = "held"
    /\ ag' = [ag EXCEPT ![a] = "started"]
    /\ toCP' = IF conn = "up" THEN Append(toCP, [type |-> "started", a |-> a]) ELSE toCP
    /\ UNCHANGED <<cp, suspects, conn, ready, toAgent, stopSig, chan, unacked, abandoned,
                   hello, welcome, okFinished, rel, lostPreparing, dropped>>

\* runtime.rs run_task 结束：Ledger::finish 在一次持锁里把执行中换成结果待发，并带上结束时执行器启动过没有（Finished::started）；
\* 被放弃的尝试的结果直接丢弃，它也不再在手上（Ledger::discarded 叫醒 serve，只影响自更新的排空，模型里没有）。
\* 成功只可能来自执行器真正启动过的尝试；安装失败（执行器没启动，start_task 返回 Err）是失败。
\* 被告知停止（stopSig）的尝试也可能报成功：取消在执行器进程退出之后才到（running.wait 已返回），或者在开始上传产物之前、
\* 没有产物要上传时到（artifacts.rs Uploader::finish、upload_all 的 borrow_and_update：开始上传之前已有的取消不打断上传），
\* 节点的结果照原样上报；只有上传期间到的取消把成功改成 cancelled（#673）。所以这里不要求 a \notin stopSig。
\* 会对 a 发取消的只有 agent_lost 和 Welcome 的放弃，那时 cp[a] 已不在 OnAgent，迟到的成功由 #applyResult 忽略。
AgentFinish(a, ok) ==
    /\ ag[a] \in {"held", "started"}
    /\ ok => ag[a] = "started"
    /\ ag' = [ag EXCEPT ![a] = IF ag[a] = "started" THEN "done" ELSE "doneUnstarted"]
    /\ chan' = IF a \in abandoned THEN chan ELSE chan \cup {<<a, ok>>}
    /\ abandoned' = abandoned \ {a}
    /\ okFinished' = IF ok THEN okFinished \cup {a} ELSE okFinished
    /\ UNCHANGED <<cp, suspects, conn, ready, toCP, toAgent, stopSig, unacked, hello, welcome, rel, lostPreparing, dropped>>

\* serve.rs serve() 的 next_result 分支（Ledger::next_result）：结果待发的结果记为待 Ack 并上报。
AgentSendResult ==
    /\ conn = "up"
    /\ \E r \in chan :
        /\ chan' = chan \ {r}
        /\ unacked' = unacked \cup {r}
        /\ toCP' = Append(toCP, [type |-> "result", a |-> r[1], ok |-> r[2]])
    /\ UNCHANGED <<cp, suspects, conn, ready, toAgent, ag, stopSig, abandoned, hello, welcome, okFinished, rel, lostPreparing, dropped>>

\* main_loop.rs run()：serve() 以「消息超过上限」（resource_exhausted）结束之后、重连之前，调用 Ledger::replace_results_over：结果待发（Handed）
\* 或待 Ack（Unacked）里整条消息超过控制面一条消息上限的结果，换成 node_error 失败（#723）。台账里同一次尝试的结果因此可以和
\* 第一次发出的不一样：成功换成失败。模型里没有大小，任何一条成功的结果都可能超限；只在断线之后换（serve 已经结束），
\* 换的是控制面没处理过的结果（超限的消息在网关读到长度前缀就被拒绝，没有解码）。失败的结果换成失败不改变模型里的东西，
\* 反过来把失败换成成功是错的（mutants.sh 的 replace-fail-to-success）。控制面一侧已经收下原结果、只是 Ack 丢了的，之后到的
\* 失败结果由 dispatch-protocol.ts #resultTask 忽略（任务已不在 ON_AGENT），和别的重发的结果一样（CPRecv 的 result）。
AgentReplaceResult ==
    /\ conn = "down"
    /\ \E r \in chan \cup unacked :
        /\ r[2]
        /\ LET new == <<r[1], FALSE>>
           IN /\ chan' = IF r \in chan THEN (chan \ {r}) \cup {new} ELSE chan
              /\ unacked' = IF r \in unacked THEN (unacked \ {r}) \cup {new} ELSE unacked
    /\ UNCHANGED <<cp, suspects, conn, ready, toCP, toAgent, ag, stopSig, abandoned, hello, welcome, okFinished, rel, lostPreparing, dropped>>

\* serve.rs serve() 的 heartbeat.tick 分支：running_tasks = Ledger::held，即 Hand：台账里的全部，
\* 包括结果已交出、还没发出的。进入 serve() 时立即发的那一次在 AgentWelcome 里。
AgentHeartbeat ==
    /\ conn = "up"
    /\ PromptDelivery => /\ toAgent = <<>>
                         /\ \A i \in 1..Len(toCP) : toCP[i].type # "hb"
    /\ toCP' = Append(toCP, [type    |-> "hb",
                             held    |-> Hand,
                             started |-> HandStarted])
    /\ UNCHANGED <<cp, suspects, conn, ready, toAgent, ag, stopSig, chan, unacked, abandoned,
                   hello, welcome, okFinished, rel, lostPreparing, dropped>>

Next ==
    \/ \E a \in Attempts : Dispatch(a) \/ LeaseExpire(a) \/ AgentStart(a)
    \/ \E a \in Attempts, ok \in BOOLEAN : AgentFinish(a, ok)
    \/ CPRecv \/ CPNack \/ CPDropNonResult \/ CPOnline \/ Disconnect
    \/ AgentConnect \/ AgentWelcome \/ AgentRecv \/ AgentSendResult \/ AgentReplaceResult \/ AgentHeartbeat

Spec == Init /\ [][Next]_vars

\* 有限的状态空间：每个方向在途的消息数有上限。
InFlight == Len(toCP) <= MaxInFlight /\ Len(toAgent) <= MaxInFlight

(* ------------------------------- 性质 ---------------------------------- *)

TypeOK ==
    /\ cp \in [Attempts -> {"none", "queued", "dispatched", "running", "success", "failed"}]
    /\ ag \in [Attempts -> {"none", "held", "started", "done", "doneUnstarted"}]
    /\ conn \in {"down", "hello", "welcome", "up"}
    /\ ready \in BOOLEAN
    /\ suspects \subseteq Attempts
    /\ stopSig \subseteq Attempts
    /\ rel.leased \cup rel.told \cup rel.released \subseteq Attempts
    /\ lostPreparing \subseteq Attempts
    /\ dropped \subseteq Attempts

\* 承诺 1：同一个节点的较新尝试在 Agent 上执行时，较早的尝试要么已经结束，要么已经被告知停止。
NoUnstoppedDuplicate ==
    \A a, b \in Attempts :
        (a < b /\ ag[a] = "started" /\ ag[b] = "started") => a \in stopSig

\* 承诺 2：没被告知停止的任务数不超过 Agent 的槽位。
SlotBound ==
    Cardinality({b \in Attempts : ag[b] \in {"held", "started"} /\ b \notin stopSig}) <= Slots

\* 承诺 3：派发只发给已准备好环境、进入了 serve 循环的 Agent（#219）：任务的租约不会算进 Agent 准备环境的时间。
AssignOnlyWhenReady ==
    \A i \in 1..Len(toAgent) : toAgent[i].type = "assign" => conn = "up"

\* 承诺 4：一个节点最多接受一次成功，而且成功来自真正执行成功的那次尝试。
AtMostOneSuccess == Cardinality({b \in Attempts : cp[b] = "success"}) <= 1
SuccessWasRun == \A b \in Attempts : cp[b] = "success" => b \in okFinished

\* 承诺 5（#505）：控制面认为已离开 Agent 之手的尝试，不在 Agent 上执行（安装中或执行器已启动）：它之后不会再产生上报，
\* 运行的加密副本可以删。租约过期不算离手，Welcome 一放弃也不算（被放弃的还在执行、结束前一直在心跳里）。
ReleasedLeftHand == \A b \in rel.released : b \notin Holding

\* 承诺 7（#1231）：Agent 丢掉一条结果之后（收到 Nack，或重发次数到了上限），同一条结果不会再被送到控制面：
\* 它不在台账里（不随 Hello、心跳上报，也不在重连后重发），也不在去控制面的路上。这之后控制面靠心跳里少了它判 agent_lost，
\* 按 retries 重跑；节点不会停在「控制面在等、Agent 已经不打算发」的活锁里无限重连。
DroppedResultNotResent ==
    /\ \A a \in dropped : a \notin AttemptsOf(chan) /\ a \notin AttemptsOf(unacked)
    /\ \A i \in 1..Len(toCP) : toCP[i].type = "result" => toCP[i].a \notin dropped

\* 承诺 6（#1020）：Agent 重连后准备环境期间（控制面已发 Welcome、还没收到之后的第一次心跳），它手上的尝试不因租约过期判丢。
\* 这期间 Agent 不发心跳，准备多久（下载新的 SDK、镜像慢）不受心跳时序的约束；判丢会强制取消一个其实还在正常执行的尝试、用掉一次重试，
\* 重试用完时节点直接失败。
NoLeaseExpiryWhilePreparing == lostPreparing = {}
=============================================================================
