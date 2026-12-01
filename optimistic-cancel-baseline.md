# 乐观更新与查询取消：回滚基准如何随业务写入移动

> 分析对象：本仓库 `packages/query-core`（版本 5.108.4）当前代码。
> 所有结论均来自源码走读与临时 vitest 用例实证（验证后已删除，未留下生产改动）。
> React 与 Preact 适配层的卸载清理走同一条 core 路径
> （`useBaseQuery.ts` 中 `observer.subscribe(...)` 的清理函数 →
> `QueryObserver.onUnsubscribe` → `destroy` → `Query.removeObserver`），
> 因此下文行为对两个适配器一致。

## 1. 结论速览

1. 查询取消时的"回滚"不是回到请求开始前的数据，而是恢复一个名为
   `#revertState` 的**完整状态快照**。该快照在每次 `fetch()` 启动时捕获
   （`packages/query-core/src/query.ts:837`），并且会被 fetch 期间发生的
   **手动写入**（`queryClient.setQueryData` → `setData(..., { manual: true })`）
   向前推进（`query.ts:999-1001`）。
2. 因此，"请求在途 → 写入乐观数据 → 取消抓取"之后，用户看到的是**乐观值本身**，
   而不是请求开始前的旧值。这是有意设计，不是缺陷：它保证乐观写入不会被一次
   取消动作顺手抹掉，也是并发乐观更新能够共存的基础。
3. 但只有走 `setData(manual: true)` 的写入会推进基准；`query.setState(...)`
   （持久化、广播、devtools 使用的路径）**不会**进基准，一次 revert 就会把它
   覆盖回 fetch 起点。两条写入通道存在不对称。
4. 网络层取消成功（abort 生效、retryer 以 `CancelledError` settle）与业务回滚完成
   是两件事。前者只表示请求停了；后者恢复什么数据，取决于取消选项和当时的基准，
   而且查询层完全不理解业务语义。调用方自己持有的快照 + `onError` 写回 +
   `onSettled` 失效重取，才是乐观更新承诺的唯一兑现方式。

## 2. 回滚基准是什么：`#revertState` 的三个写入点

`Query` 实例持有一个私有字段 `#revertState?: QueryState`（`query.ts:297`）。
注意它存的是**整个 `QueryState`**（data、status、error、isInvalidated、
dataUpdatedAt、各类计数器），不只是 data。

| 时机 | 代码位置 | 对基准的影响 |
| --- | --- | --- |
| 每次 `fetch()` 建完 retryer 之前 | `query.ts:837` `this.#revertState = this.state` | 以**本次 fetch 启动瞬间**的状态为基准；重复 fetch 会反复覆盖，基准永远对应最新一次在途请求 |
| dispatch `success`，且 `manual: true`（即 `setQueryData` 类写入） | `query.ts:1001` `this.#revertState = action.manual ? newState : undefined` | 手动写入后，基准被推进为"包含新数据的新状态"；fetch 状态（如 `fetching`）因 `query.ts:993-997` 的 manual 分支被保留 |
| dispatch `success`，非 manual（fetch 正常落地） | 同上，置为 `undefined` | fetch 成功后不再需要回退基准 |
| 取消时 `onCancel` 回调 | `query.ts:853-861` | 仅当 `CancelledError.revert` 为真时，`setState({ ...this.#revertState, fetchStatus: 'idle' })` 恢复快照 |

关键推论：**基准不是固定在"请求开始前"的锚点，而是一个会被业务手动写入持续改写的
滚动快照。** 手动写入的设计意图在源码注释里写得很明确
（`query.ts:999-1000`）：fetch 成功后基准不再需要；而手动更新要把新状态捕获下来，
以便随后发生取消时可以回到它——换句话说，取消不允许吞掉一次手动写入。

### 两条写入通道的不对称

- `queryClient.setQueryData`（`queryClient.ts:316-318`）最终调用
  `setData(data, { ...options, manual: true })`，走 `success` reducer，**会**推进基准。
- `query.setState(partial)`（`query.ts:413-415`）只 dispatch 一个 `setState`
  合并动作，**完全不触碰** `#revertState`。持久化插件恢复、跨标签广播、
  devtools 手工改数据都走这条路。

实证（临时用例 G）：fetch 在途时调用 `query.setState({ data: 'restored' })`，
随后 `cancelQueries`（默认 revert），最终 data 回到了 fetch 起点的
`'server-v1'`，persister 写入被整体覆盖。

## 3. 三条取消路径如何共同决定最终数据

### 3.1 主动取消：`queryClient.cancelQueries` / `query.cancel`

`cancelQueries` 的默认选项是 `{ revert: true }`
（`queryClient.ts:466`），对每个匹配查询调用 `query.cancel`
（`query.ts:429-433`）。retryer 的 `cancel` 构造一个带标志的 `CancelledError`
并 reject（`retryer.ts:167-174`，错误类见 `retryer.ts:120-128`），随后
`onCancel` 与 `fetch()` 的 catch 共同决定结局：

| 取消选项 | onCancel（`query.ts:853-861`） | fetch catch（`query.ts:901-918`） | 用户最终看到 |
| --- | --- | --- | --- |
| `revert: true`（默认），且有旧数据 | 恢复 `#revertState` 快照并置 `fetchStatus: 'idle'` | 把取消错误转换成数据，promise 以当前 `state.data` resolve | 基准快照里的数据（可能已被乐观写推进） |
| `revert: true`，但无数据（首次 fetch） | 同样恢复快照（pending 态） | 无 data 可返回，promise 仍以 `CancelledError` reject | 回到 pending、data 为 undefined |
| `revert: false` | 只 abort，不动状态 | 走 `error` action（`query.ts:1005-1020`） | **data 原样保留**（含乐观值），但 `status: 'error'`、`error: CancelledError`、`isInvalidated: true`、`fetchStatus: 'idle'` |
| `silent: true` | 只 abort，不恢复 | 若已有新 fetch 接管则搭车新 promise，否则重新抛出 | 不发生回滚；用于 `cancelRefetch` 替换（`query.ts:720-722`）和缓存移除时的 `destroy`（`query.ts:441-445`） |

实证（临时用例 D/I）：在途写入乐观值后以 `revert: false` 取消，data 仍是乐观值，
但查询进入 error 态并被标记失效——"值留下了，状态却错了"，UI 若同时渲染
`isError` 会出现矛盾。

### 3.2 观察者离开：组件卸载的隐式取消

最后一个观察者被移除时（`query.ts:636-661`），若存在 retryer：

- **signal 已被 queryFn 消费**（读取过 `context.signal`，
  `#abortSignalConsumed` 为真），或查询处于 `paused + pending`：
  调用 `cancel({ revert: true })`——与主动取消同一套基准恢复逻辑；
- **否则**只调用 `cancelRetry()`（`retryer.ts:175-177`）：停止后续重试，
  当前这一次请求继续跑完，结果仍会写入缓存。源码注释解释了原因
  （`query.ts:642-643`）：传输层不支持取消时，让请求继续以便结果能被缓存。

实证（临时用例 C）：消费了 signal 的 queryFn 在途、写入乐观值后卸载最后观察者，
查询以 `revert` 恢复，结果停在乐观值、`fetchStatus: 'idle'`——因为基准已被
手动写推进。反过来，若 queryFn 不消费 signal，卸载不会真正停下请求，晚到的
响应仍可能覆盖乐观值（见 3.4 的用例 H）。

### 3.3 变更失败：mutation 层没有自动回滚

`Mutation.execute`（`mutation.ts:304-469`）只负责跑 mutationFn 和生命周期回调，
**它本身不修改任何查询缓存**。回滚完全是应用代码的责任：

- `onMutate` 中用户自己快照旧值、写乐观值，并把快照作为 context 返回
  （`mutation.ts:353-364`）；
- 失败时 `onError` 被调用（`mutation.ts:422-431`），由用户把快照写回；
  每个回调都被单独 try/catch，回调抛错不会掩盖原始 mutation 错误；
- `onSettled` 中的 `invalidateQueries` 触发权威 refetch，作为最终收敛手段。

这里存在**两层互相独立的"回滚"**：

1. 查询层 revert：取消 fetch 时恢复 `#revertState`，无业务语义；
2. 应用层回滚：`onError` 里用自持快照做一次新的 `setQueryData`——
   而这次写入本身又是 manual 写，会再次推进基准。

两者可以叠加也可以冲突。例如 `onError` 回滚写发生在另一条在途 fetch 期间，
该 fetch 随后被取消时，恢复出的将是"回滚写之后"的状态，而不是任何更早的状态。
mutation 层不保存查询的旧值，应用不持快照就没有任何东西可以回退。

### 3.4 不取消会怎样：晚到的响应直接覆盖

实证（临时用例 H）：在途写入乐观值但不取消，fetch 正常完成后
`setData(data)`（`query.ts:890`）以服务端数据覆盖乐观值，基准同时被清空。
这正是文档要求在 `onMutate` 里先 `cancelQueries` 的原因
（`docs/framework/react/guides/optimistic-updates.md:102-115`）。

## 4. 时序实证汇总

以下结果来自在本仓库运行的临时 vitest 用例（fake timers，验证后已删除）：

| 用例 | 时序 | 取消方式 | 最终 data | 说明 |
| --- | --- | --- | --- | --- |
| A | fetch → `setQueryData('optimistic')` → cancel | `revert:true` 默认 | `'optimistic'` | 基准被手动写推进，**回不到请求前的 `'server-v1'`** |
| B | fetch → cancel → `setQueryData('optimistic')` | `revert:true` | `'optimistic'` | 文档推荐顺序；取消后无在途请求，乐观写稳定落地 |
| C | fetch（消费 signal）→ 乐观写 → 卸载最后观察者 | `removeObserver` 内部 `revert` | `'optimistic'`，idle | 隐式取消与主动取消共用基准 |
| D/I | fetch → 乐观写 → cancel | `revert:false` | `'optimistic'`，但 `status:'error'`、`isInvalidated:true` | 值保留、状态污染 |
| E | fetch → 乐观写 1 → 乐观写 2 → cancel | `revert:true` | 第二次乐观值 | 每次 manual 写都推进基准，旧值 `'v0'` 再不可达 |
| G | fetch → `query.setState(持久化恢复)` → cancel | `revert:true` | fetch 起点旧值 | 非 manual 写不进基准，被恢复动作覆盖 |
| H | fetch → 乐观写 → 不取消，等响应落地 | 无 | 服务端新值 | 乐观值被晚到响应覆盖 |
| F | `onMutate` 快照+乐观写 → `onError` 用快照 `setQueryData` | 应用层回滚 | 快照旧值 | 业务回滚只有应用层能兑现 |

用例 A 同时验证了 `fetch()` catch 的另一个行为（`query.ts:909-917`）：
有旧数据时，revert 取消会把命令式 `queryClient.query(...)` 返回的 promise
转为以当前 `state.data`（此时即乐观值）resolve，而不是 reject。

## 5. 调用方怎样安排动作，才能兑现乐观更新承诺

1. **严格遵守"先取消、再快照、后乐观写"的顺序，并 `await` 取消完成。**
   取消 settle 后缓存中没有在途 fetch，随后的乐观写既不会被晚到响应覆盖，
   也不会被某次 revert 的快照波及（那时快照捕获于乐观写之前，本来就不含乐观值；
   而乐观写发生时已无在途 fetch，不存在被恢复的机会）。
2. **业务快照必须自己持有并经 `onMutate` 返回**（如 `previousTodos`），
   在 `onError` 中显式 `setQueryData` 写回。不要把 `cancelQueries` 的
   revert 当成业务回滚——它只恢复查询 fetch 的内部基准，不理解业务语义，
   而且基准可能已经被自己或别的 mutation 推进。
3. **`onSettled` 无条件 `invalidateQueries`**，让一次权威 refetch 成为最终
   仲裁者；回滚写只负责失败到重取之间的窗口。
4. **多个并发 mutation 作用于同一 query 时，各自独立快照、独立取消。**
   当前基准语义恰好保护了这种场景：后一个 mutation 的 cancel 恢复出的基准
   包含前一个 mutation 的 manual 乐观写，不会把它抹掉。若改成"手动写不推进基准"，
   后到的取消反而会清掉先到的乐观更新（参见第 6 节）。应用层回滚则要基于
   各自快照做精确合并，避免整体覆盖彼此的改动。
5. **不要用 `revert: false` 来"保住乐观值"。** 它会留下 error 状态和失效标记
   （用例 D/I）。需要确定性保留乐观值时，用场景 B 的顺序（先取消再写），
   或在应用层持有快照。
6. **不要把 `query.setState`（持久化/广播/devtools 通道）当乐观写使用。**
   它不进基准，一次 revert 就会把它覆盖（用例 G）。
7. **对不消费 `signal` 的 queryFn 保持警惕。** 卸载只会 `cancelRetry`，
   当前请求仍可能落地；需要确定性保护就在 `onMutate` 显式 `cancelQueries`，
   不要依赖卸载的隐式取消。

## 6. 保持现状 vs. 调整回滚基准：兼容性代价

### 保持现状（建议）

- 语义可以准确表述为：*revert 恢复"本次 fetch 起点的状态，叠加此后所有手动写入
  形成的最新基准"*，而不是"请求前的值"。
- 代价是心智模型上的意外感（用例 A/E）：一旦 manual 写介入，请求前的旧值在查询
  层再不可达。但文档化的乐观更新模式本来就要求调用方自持快照，旧值并未真正丢失。
- 已知不对称：`setState` 通道不进基准（用例 G），影响持久化/广播插件与取消的
  组合，属于既有局限，应单独评估，不应与本议题混改。

### 调整方案 A：冻结基准，手动写不再推进 `#revertState`

- 直接破坏当前被注释和行为锁定的契约（`query.ts:999-1001`）。任何依赖
  "fetch 在途时的 `setQueryData` 能在取消后存活"的代码都会回归——文档虽推荐
  先取消再写，但并发 mutation、第三方库、未严格按顺序编写的应用都依赖这个安全网。
- 并发乐观更新场景受害最直接：mutation B 启动的 fetch 若以冻结的旧状态为基准，
  B 的取消会抹掉 mutation A 已经落地的乐观写。
- 现有测试 `query.test.tsx:1107`（#5968，连续失效后卸载须回到上一份数据）
  等围绕 revert 的用例需要重新审视，属于行为级 breaking change，需要新的 major
  版本与迁移路径。

### 调整方案 B：让 `setState` 也推进基准（修复通道不对称）

- 会改变 hydration 恢复、跨标签广播、devtools 编辑与取消交互的既有行为，
  影响所有持久化适配包（`query-persist-client-core`、各 persister、
  broadcast 实验包），同样是行为变更，需要配套 changeset 与全适配器回归。

### 成本与建议

任何调整都触及 `Query` 核心状态机，按 AGENTS.md 的要求本应保持框架无关核心稳定、
把修正限制在受影响适配器内；而此问题不存在适配器层面的局部修法。若未来确需
两种语义并存，合理方向是新增按写入声明基准策略的 API，而非改变默认行为，
届时需评估新增 API 的 bundle 成本与 tree-shaking 影响。**当前默认行为在
并发正确性上是自洽的，建议保持，并把"业务回滚靠应用快照"作为明确契约文档化。**

## 7. 为什么"网络取消成功"不等于"业务回滚完成"

1. `onCancel` 中 `abortController.abort()` 是无条件调用的（`query.ts:860`），
   但 abort 只是一个信号：queryFn 可以忽略它；未消费 signal 时传输层根本无法
   取消，卸载路径甚至只停重试（`cancelRetry`）。
2. 即使请求确实因 abort 而 reject，业务数据是否恢复还取决于
   `CancelledError.revert/silent` 标志与**当时的** `#revertState`：
   `revert:false` 与 `silent` 完全不恢复；`revert:true` 恢复的也可能是已被
   乐观写推进的基准（用例 A）。
3. `query.cancel()` 返回的 promise 只等 retryer 的 promise settle
   （`query.ts:429-433`），`cancelQueries` 还会吞掉所有异常
   （`queryClient.ts:474`）。它 resolve 只表示取消动作走完，不表示 UI 已回到
   任何业务期望值。
4. 真正的业务回滚承诺只能由三件事兑现：调用方自持的旧值快照、`onError` 中的
   显式写回、`onSettled` 的失效重取。查询层取消是并发协调工具，不是业务事务。

## 8. 验证记录与涉及代码索引

- 验证方式：在 `packages/query-core/src/__tests__/` 下编写临时 vitest 用例，
  以 fake timers 复现第 4 节全部 9 个时序场景并断言最终状态，全部通过后删除
  临时文件，工作树恢复干净；未修改任何生产代码。
- 复跑既有测试的命令（本环境 pnpm 版本不满足 engines，直接调用 vitest）：
  `packages/query-core` 下 `../../node_modules/.bin/vitest run <file>`。
- 本文不包含生产代码或包发布面的变更，无 bundle 尺寸影响，Size limit 测量
  不适用（无 Preview CI 可引用，记为不适用而非零）；按 CONTRIBUTING，
  纯文档/分析产物也不需要 changeset。

关键代码位置：

- 基准捕获与恢复：`packages/query-core/src/query.ts:837`、`:853-861`、`:988-1004`
- 主动取消与选项语义：`query.ts:429-433`、`queryClient.ts:462-475`、
  `retryer.ts:120-128`、`:167-177`
- 观察者离开：`query.ts:636-661`、`queryObserver.ts:127-131,166-171`
- 手动写入与非手动写入的分野：`queryClient.ts:286-319`、`query.ts:390-415`
- fetch 成功落地覆盖与取消后的 promise 解析：`query.ts:877-948`
- mutation 生命周期与回滚回调：`packages/query-core/src/mutation.ts:339-460`
- 官方乐观更新模式：`docs/framework/react/guides/optimistic-updates.md:96-162`
- 取消选项文档：`docs/framework/react/guides/query-cancellation.md:160-207`
