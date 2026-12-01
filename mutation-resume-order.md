# Mutation 作用域排队与持久化恢复顺序诊断

- 仓库：TanStack/query（工作区 `/srv/fb2/morning2011/0012-query-4-c1677675`）
- 基线提交：`e7916a9`（`chore(*): replace the 'eslint-plugin-react-hooks' JS plugin with Oxlint's native 'react' rules … (#12707)`），分支 `task/12`，分析开始时工作区 clean
- 诊断日期：2026-12-01
- 问题场景：浏览器离线时提交的 mutation 带有 `scope.id`，在作用域内排队；页面/会话恢复并从持久化状态 hydrate 后，业务需要确认：**提交顺序是否仍然成立、失败会不会拖垮后续、不同作用域是否互相阻塞、原先的乐观更新与回滚上下文能否继续生效**
- 结论性质：本文所有机制结论均给出 `文件:行号` 的源码依据；所有运行结论均来自我在当前代码上实际执行的临时 Vitest 探针与仓库现有测试（见第 6 节）。探针为验证用临时文件，验证后已删除，**未改动任何生产代码**

---

## 1. 结论速览（直接回答两个问题）

1. **同作用域（相同 `scope.id`）的 FIFO 串行顺序，在「在线提交排队」和「离线持久化 → 重载恢复」两条路径上都成立。** 队列就是 `MutationCache` 内 `Map<scopeId, Mutation[]>` 的数组插入顺序；脱水按缓存 `Set` 的插入序输出数组，`JSON` 序列化/反序列化保持数组顺序，`hydrate` 按数组顺序 `build` 并重新入队。运行探针 P1 实测：三个同作用域突变经 `JSON.stringify → JSON.parse → hydrate → resumePausedMutations()` 后，`mutationFn` 启动顺序为 `[1, 2, 3]`，且第 1 个突变的全部完成回调（cache 级 → 选项级、onError/onSettled）结束之后，第 2 个的 `mutationFn` 才启动。
2. **先前变更失败不会阻断同作用域的后续工作。** 推进下一个的动作放在 `Mutation.execute()` 的 `finally` 中（`packages/query-core/src/mutation.ts:461-468` → `MutationCache.runNext`），成功和失败两条路径都会执行。探针 P1 中 n=1 以 `boom-1` 失败（`retry: 0`），n=2、n=3 仍按序成功；P2 进一步证明作用域 A 的首个突变失败后，同作用域的 A2 照常启动，而作用域 B 的突变与 A 并行、不受影响。
3. **不同作用域之间互不阻塞，无 scope 的突变始终并行。** 每个 `scope.id` 对应独立数组，资格判定 `canRun` 与推进 `runNext` 都只查找同一 id 的队列（`mutationCache.ts:227-262`）。恢复扇出时各作用域队首被同时放行（P2 实测 `resume-start:A1` 与 `resume-start:B1` 在同一轮同步扇出中相继启动）。
4. **恢复后复用的是原 `onMutate` 返回的 `context`，恢复路径不会重新执行 `onMutate`**（`mutation.ts:336-365`）。因此：不会产生第二次乐观写入；原乐观更新的回滚快照（如 `{ previousData }`）随 `state.context` 一起被序列化、恢复，并原样送达恢复后运行的所有完成回调（P1/P6 实测上下文完整）。
5. **但「乐观更新在重载后能否自动回滚」存在明确的责任边界：** 持久化的是查询数据与 `state.context`，**不是**组件里 `useMutation` 的 `onError` 闭包，也不是任何函数型配置。重载后新挂载的 `useMutation`  observer 不会附着到 hydrate 恢复出来的无头 `Mutation` 上（P5 实测：组件级 `onError/onSuccess` 调用 0 次，hook 结果仍为 `idle`；cache 级 `onError` 带恢复的 context 正常触发 1 次）。跨重载的回滚/通知必须由 `MutationCache` 全局回调或 `setMutationDefaults` 注册的 mutation 选项承担，或像官方离线示例那样在恢复完成后 `invalidateQueries()` 用服务端状态校正（`docs/framework/react/guides/mutations.md:367-387`、`examples/react/offline-tanstack-router/src/App.tsx:60-65`）。
6. **一个需要知晓的实现瑕疵：** 恢复扇出时，对「仍被作用域挡在后面」的恢复突变，`execute` 的 restored 分支会先无条件派发一次 `continue`（把 `isPaused` 瞬时置为 `false`），随后 retryer 的 `start()` 发现 `canStart()===false` 又派发 `pause`（置回 `true`）。探针 P4 实测该瞬态下用默认脱水谓词会得到 `[]`/缺项快照（快照序列 `[[2],[],[2],[2],[],[]]`）。仓库自带的节流 persister 以「最新一次快照参数」合并写入，且 React Provider 在 `onSuccess` 里触发 resume 时持久化订阅尚未安装，所以**官方标准链路不会因此丢队列**；但自定义即时写入的 persister、或在 cache 上挂订阅者做快照/审计的业务，可能观察到虚假的「已恢复/未暂停」事件或中间态快照（详见第 7 节风险 R1）。

---

## 2. 端到端链路还原

### 2.1 离线提交阶段（原会话）

以「浏览器离线 + 同一 `scope.id='orders'` 连续提交 M1/M2/M3」为例：

1. 业务调用 `useMutation(...).mutate(vars)`（或直接 `mutationCache.build(...).execute(vars)`）。`MutationObserver.mutate` 总是 `mutationCache.build(client, observer.options)` 新建一个 `Mutation`，再 `addObserver` 并 `execute`（`packages/query-core/src/mutationObserver.ts:217-232`）。
2. `MutationCache.build` → `new Mutation(...)` → `this.add(mutation)`（`mutationCache.ts:144-160`）。`add` 把突变加入 `#mutations: Set`，并因 `options.scope.id` 把它 push 进 `#scopes.get('orders')` 数组；数组顺序即 `mutate` 调用顺序（`mutationCache.ts:167-179`）。
3. `Mutation.execute` 创建 `Retryer`，其中 `canRun: () => this.#mutationCache.canRun(this)`（`mutation.ts:315-334`）。此时 `state.status` 还是 `idle`（非恢复），走新建分支：派发 `pending`（写入 `variables`、`submittedAt: Date.now()`、`isPaused = !retryer.canStart()`），然后依次 await **cache 级 `onMutate`** 与**突变选项 `onMutate`**，把返回值存入 `state.context` 并再次派发 `pending`（`mutation.ts:343-365`）。
   - 注意：**`onMutate`（含乐观写缓存）在排队判定之后、但在 `mutationFn` 之前立即执行**——即使该突变因作用域/网络尚未获得执行资格，乐观更新也已经发生。这是「提交即乐观」的既有语义。
4. `retryer.start()`：`canStart() = canFetch(networkMode) && canRun()`（`retryer.ts:188`）。离线时默认 `networkMode:'online'` → `canFetch` 为 false（`retryer.ts:96-100`，`onlineManager` 初始 `#online=true`，但浏览器 `offline` 事件或测试 spy 可置 false，见 `onlineManager.ts:15-42,96-105`）；对 M2/M3，`canRun` 还会因队首是更早的 pending 突变而返回 false（`mutationCache.ts:227-242`）。
   - `canStart()` 为 false 时，`start()` 走 `pause(canStart).then(run)`：挂起一个 `continueFn`，并同步回调 `onPause` → 派发 `pause` → `state.isPaused=true`（`retryer.ts:206-220,302-312`；`mutation.ts:326-328`）。
   - 于是离线场景下 M1/M2/M3 全部 `status:'pending', isPaused:true`，且**三个 `onMutate` 都已执行、context 都已生成**（P1 的 `BEFORE_DEHYDRATE` 实测正是如此）。
5. 持久化订阅：`persistQueryClientSubscribe` 同时订阅 QueryCache 与 MutationCache 的 `added/removed/updated` 事件，每个事件触发一次 `persistQueryClientSave`（`packages/query-persist-client-core/src/persist.ts:190-224`）。save 调用 `dehydrate(queryClient, dehydrateOptions)`（`persist.ts:169-182`）。
6. 默认 `shouldDehydrateMutation = m => m.state.isPaused`（`hydration.ts:209-211`），所以三个暂停突变全部进入快照。`dehydrateMutation` 直接保存 `mutation.state`（整体，含 `context/variables/error/failureCount/failureReason/submittedAt/isPaused/status`）外加 `mutationKey`、`scope`、`meta`（`hydration.ts:80-85,120-127`）。突变数组来自 `mutationCache.getAll()`（`Array.from(#mutations)`）的 `flatMap`，即插入序（`hydration.ts:254-259`；`mutationCache.ts:299-301`）。
7. 经 persister 序列化（`JSON.stringify` 或自定义 serialize）写入存储。随包的 `createAsyncStoragePersister`/`createSyncStoragePersister` 默认带 1000ms 节流，且节流器「调用期间只更新 `lastArgs`，实际写入始终用最新一次快照参数」（`packages/query-async-storage-persister/src/asyncThrottle.ts:39-60`；sync 版同理）。

### 2.2 恢复阶段（新会话/重载）

8. `PersistQueryClientProvider` 挂载后在 effect 中调用 `persistQueryClientRestore`：`persister.restoreClient()` → 校验 `timestamp/maxAge/buster` → `hydrate(queryClient, persistedClient.clientState, hydrateOptions)`（`persist.ts:125-160`；`packages/react-query-persist-client/src/PersistQueryClientProvider.tsx:44-62`）。
9. `hydrate` 对 `dehydratedState.mutations` **按快照数组顺序**逐个 `mutationCache.build(client, { ...hydrate 默认选项, ...快照里的 mutationKey/scope/meta }, state)`（`hydration.ts:317-327`）。`Mutation` 构造时直接采用传入 state（`mutation.ts:164`），因此恢复出的实例具有：`status:'pending'`、`isPaused:true`、原 `variables`、原 `context`、原 `submittedAt`、原 `failureCount`；但 **`#retryer` 为 undefined**（实例字段不跨序列化），且 **`#observers` 为空**。`build`→`add` 按原顺序重建 `#scopes` 队列。
10. `hydrate` **只恢复数据与缓存结构，不启动任何突变**。恢复完成后 Provider 调用业务传入的 `onSuccess`（官方文档与示例在此调用 `queryClient.resumePausedMutations()`，`docs/.../mutations.md:379-382`、`examples/react/offline-tanstack-router/src/App.tsx:60-65`）；随后 `setIsRestoring(false)` 触发 effect 重跑并安装持久化订阅（`PersistQueryClientProvider.tsx:55-67`）。
11. 另有两条自动恢复路径：
    - `QueryClientProvider` 挂载时 `client.mount()`，注册 `onlineManager`/`focusManager` 订阅；重新上线或窗口重新聚焦时调用 `resumePausedMutations()`（`packages/react-query/src/QueryClientProvider.tsx:71-78`；`queryClient.ts:103-119`）。
    - `onlineManager` 单例初始值就是 `true`，且只在 `setOnline` 检测到**变化**时通知（`onlineManager.ts:16,96-105`）。所以「重载时本来就在线」不会产生 online 事件，恢复必须依赖第 10 步的显式调用（或业务自己的入口）。
12. `QueryClient.resumePausedMutations()` 先检查 `onlineManager.isOnline()`，离线时直接 resolve（`queryClient.ts:847-852`）；在线时委托 `MutationCache.resumePausedMutations()`：取 `getAll().filter(m => m.state.isPaused)`，在一个 `notifyManager.batch` 中 `Promise.all(paused.map(m => m.continue().catch(noop)))`（`mutationCache.ts:372-380`）。
13. 对恢复突变，`Mutation.continue()` 中 `this.#retryer?.continue()` 为空（无 retryer），于是因 `state.status==='pending'` 调用 `this.execute(this.state.variables!)`（`mutation.ts:263-272`，注释明确「continuing a mutation assumes that variables are set, mutation must have been dehydrated before」）。
14. `execute` 为每个恢复突变新建 retryer；`restored = state.status==='pending'` 为 true，于是**跳过整个 `onMutate` 段**，直接 `onContinue()` 派发 continue（`mutation.ts:336-342`）。随后 `retryer.start()` 的资格判定重新生效：
    - 队首且网络允许 → `canStart()` true → 立即 `run()` 调用 `mutationFn`；
    - 仍被同作用域更早的 pending 突变挡住（或仍离线）→ `pause(canStart)` 挂起并派发 `pause`，等待被 `runNext`/`resumePausedMutations`/online 事件 `continueFn` 唤醒。
15. 一个突变 settle（成功或失败）后，`execute` 的 `finally` 清空自身 retryer 并调用 `mutationCache.runNext(this)`：在同 scope 数组中找**第一个 `m !== this && m.state.isPaused`** 的突变并 `m.continue()`（`mutation.ts:461-468`；`mutationCache.ts:251-262`）。由此形成跨重启也能闭合的串行链。

### 2.3 时序（P1 实测事件流，`n` 为变量序号）

```
扇出（resumePausedMutations 同步 map 内）:
  event:continue:n1 paused=false status=pending   # 队首：正确放行，fn 启动
  event:continue:n2 paused=false status=pending   # 恢复分支的“虚假 continue”
  event:pause:n2    paused=true  status=pending    # retryer 判定仍被挡，重新挂起
  event:continue:n3 paused=false status=pending   # 同上
  event:pause:n3    paused=true  status=pending
n1 失败（retry=0），完整回调链后:
  event:error:n1 paused=false status=error         # 注意：error dispatch 在全部回调之后
  → finally runNext(n1) → 唤醒 n2:
  event:continue:n2 paused=false status=pending   # 真正的晋升
  event:success:n2 paused=false status=success
  → runNext(n2) → n3:
  event:continue:n3 paused=false status=pending
  event:success:n3 paused=false status=success
```

里程碑时序（P1 实测，节选）证明「前一个的通知链完整结束才启动下一个 fn」：

```
c2-fn-start:1 → c2-fn-fail:1
→ c2-cache-onError:1 ctx={"snapshot":"optimistic-snap-1","n":1}
→ c2-default-onError:1 ctx={...}
→ c2-cache-onSettled:1:error ctx={...}
→ c2-default-onSettled:1:error
→ c2-fn-start:2 → c2-fn-ok:2
→ c2-cache-onSuccess:2 ctx={"snapshot":"optimistic-snap-2","n":2}
→ c2-default-onSuccess:2 ... → c2-cache-onSettled:2:success → c2-default-onSettled:2:success
→ c2-fn-start:3 → …（同构）
```

---

## 3. 三个核心概念的关系：执行资格、上下文、完成通知

### 3.1 执行资格（谁现在能跑）

资格是**两层布尔判定 + 一个等待原语**：

- 网络层：`canFetch(networkMode)`——`networkMode` 缺省/`'online'` 要求 `onlineManager.isOnline()`；`'always'` 恒 true（`retryer.ts:96-100`）。
- 作用域层：`MutationCache.canRun(m)`——取同 scope 数组中**第一个** `status==='pending'` 的突变 `firstPending`；无 scope 恒 true；有 scope 时「没有 pending（首次启动场景）」或「自己就是第一个 pending（晋升场景）」才放行（`mutationCache.ts:227-242`）。
- 启动判定 `canStart = canFetch && canRun`（`retryer.ts:188`）；重试退避后的恢复判定 `canContinue = focusManager.isFocused() && (networkMode==='always' || online) && canRun()`（`retryer.ts:183-186`）。两者差异是有意的：**队列等待（start 前）不要求窗口聚焦；重试间隙的暂停恢复还要求聚焦**（对应现有测试 `mutation.test.tsx:578-639`「should start the next mutation in the same scope while the window is not focused」）。
- 等待原语 `pause(canResume)` 把 `continueFn` 暴露给外部；`Retryer.continue()` 调用 `continueFn?.()`，而包装后的 resolver 只在 `isResolved() || canResume()` 时真正放行（`retryer.ts:206-220,295-298`）。因此「提前调用 continue」（如恢复扇出对所有暂停突变调用、或重复 resume）不会让不满足资格的突变偷跑——P3 实测重复并发 resume 时 `mutationFn` 只调用 1 次。

资格与队列顺序的耦合点：队列顺序只存在于 `#scopes` 数组；`canRun` 不读 `submittedAt`、不读 mutationId，只用数组顺序 + status。settled 突变仍留在数组中（直到 GC/remove），但它们 `status` 不再是 pending，因此队首判定自然跳过它们。

### 3.2 上下文（乐观更新的载体）

- 上下文唯一来源是突变选项 `onMutate` 的返回值；新建执行时先跑 cache 级 `onMutate`（不允许返回值），再跑选项 `onMutate`，结果通过 `pending` action 写入 `state.context`（`mutation.ts:346-364`；类型见 `mutation.ts:30-40`）。
- 所有完成回调（cache 的 `onSuccess/onError/onSettled` 与选项的同名回调）都把 `this.state.context` 作为 `onMutateResult` 参数传入（`mutation.ts:373-454`）；observer 的 per-call 回调从 `#currentResult.context` 读取（`mutationObserver.ts:259-260`）。
- 持久化把整个 `state` 放进快照（`hydration.ts:120-127`），所以 context 随 JSON 往返保真（前提是 context 本身可序列化——典型的 `{ previousData }` 是纯数据；若 context 含函数/循环引用/不可序列化对象，`JSON.stringify` 会抛错或丢字段，save 的错误被 `persistQueryClientSave` 的调用方 `.catch` 记录，见 `persist.ts:193-202`）。
- 恢复执行走 `restored` 分支，**不调用任何 `onMutate`**（P1 中注册在 defaults 上的 `onMutate` 调用次数为 0；仓库现有测试 `hydration.test.tsx:576-683` 同样断言 `clientOnMutate` 未被调用、而 `clientOnSuccess` 收到原 context `{ optimisticTodo: { id: 1, text: 'text' } }`）。这保证上下文不被新会话的 `onMutate` 覆盖、乐观写不被重复施加。

### 3.3 完成通知（谁会被通知、按什么顺序）

一次执行 settle 时，通知分两条独立通道：

**通道 A：Mutation 状态机 → 已附着的 MutationObserver + MutationCache 订阅者。**
- 成功：四个回调全部 await 完成后才 `dispatch({type:'success'})`（`mutation.ts:372-406`）；失败：四个回调各自包在独立 `try/catch` 中（回调抛错只 `void Promise.reject(e)`，不掩盖原始错误），全部完成后才 `dispatch({type:'error'})` 并 re-throw（`mutation.ts:408-460`）。
- `#dispatch` 用 `notifyManager.batch` 同步遍历 `#observers` 调 `observer.onMutationUpdate(action)`，并向 cache 监听者发 `updated` 事件（`mutation.ts:527-538`）。`MutationCache.notify` 自身也在 batch 中同步调用监听器（`mutationCache.ts:359-365`；`notifyManager.ts:69-81`）。React 侧 `test-setup` 把 notify 函数包成 `act`；生产中 `useSyncExternalStore` 的订阅回调经 `notifyManager.batchCalls` 调度（`packages/react-query/src/useMutation.ts:210-218`）。
- `MutationObserver.#notify` 还会在收到 `success/error` action 时触发**该 observer 本次 mutate 携带的 per-call `onSuccess/onError/onSettled`** 以及 observer 选项上的回调链路之外的 call-site 回调（`mutationObserver.ts:250-320`）。这些回调的前提是 observer 附着在这个 Mutation 上。

**通道 B：回调函数链本身（不经事件）。** 顺序固定为：
`MutationCache.config.onSuccess` → `mutation.options.onSuccess` → `MutationCache.config.onSettled(data,null,…)` → `mutation.options.onSettled`（成功，`mutation.ts:372-404`）；失败对称：cache `onError` → 选项 `onError` → cache `onSettled(undefined,err,…)` → 选项 `onSettled`（`mutation.ts:410-457`）。

**恢复场景的通知拓扑（关键）：** hydrate 构建的 Mutation 没有任何 observer（`#observers=[]`），而重载后 React 树里的 `useMutation` 是一个**全新的 `MutationObserver`**，其 `#currentMutation` 为 undefined；`onSubscribe` 只在 `#currentMutation` 存在时才 `addObserver`（`mutationObserver.ts:131-137`），hook 也只会在用户再次调用 `mutate()` 时通过 `MutationObserver.mutate` 新建并附着一个**新的** Mutation（`mutationObserver.ts:217-232`；`useMutation.ts:197-231`）。因此恢复突变 settle 时：
- 通道 A 中只有 **MutationCache 订阅者**（persist 的 save 监听、devtools、业务 `mutationCache.subscribe`）收到 `updated`；
- 通道 B 中只有**恢复突变自身 `options` 上的回调**——而这些 options 来自 hydrate 合并后的 client 默认配置（`defaultOptions.mutations`、`setMutationDefaults` 按键注册、`hydrateOptions.defaultOptions.mutations`），快照里只有 `mutationKey/scope/meta/state`，**没有函数**（`hydration.ts:317-327`；`queryClient.ts:1148-1163`）。

P5 在 `MutationObserver` 层直接验证了这一拓扑：恢复后新建并订阅的 observer，其选项级 `onError/onSuccess` 调用数为 0、`getCurrentResult().isIdle===true`；同一个恢复突变上的 cache 级 `onError` 被调用 1 次且收到 `{ previous: 'prev-data' }`，defaults 注册的 `mutationFn` 恰好执行 1 次。

### 3.4 失败时后续工作的命运 & 跨作用域隔离

- **同作用域：失败 = 正常晋升信号。** `runNext` 的调用在 `finally`，不看成功/失败（`mutation.ts:461-468`）；它只挑选「同 scope、非自身、`isPaused`」的下一个（`mutationCache.ts:254-258`）。P1/P2 均实测失败后队列继续。
- **重试中的头部：** 若 `retry>0` 且尚有重试预算，失败后 retryer 在 `sleep(retryDelay)` 后检查 `canContinue()`，不满足（离线/失焦/被挡——头部不会被自己的 scope 挡）则进入 retryer 内部 `pause(canContinue)`，此时 mutation 状态为 `pending`+`isPaused:true`（`retryer.ts:262-287`；`onFail` 只更新 `failureCount/failureReason`，`mutation.ts:323-325,476-481`）。它仍是数组中第一个 pending，后续突变继续等待；重试耗尽才 reject → execute 错误链 → `finally runNext`。即**重试预算与退避是队列延迟的一部分**，但不会取消队列。
- **回调抛错：** 完成回调逐个 try/catch，单个回调抛错不会中断 `runNext`（`mutation.ts:418-457`）；但抛错会以 `void Promise.reject(e)` 变成 unhandled rejection（仓库既有行为）。
- **跨作用域：** `#scopes` 是 `Map<id, Array>`，`canRun/runNext/scopeFor` 全部以 `options.scope?.id` 为键（`mutationCache.ts:125,169-177,228-236,252-259,388-390`）。一个 scope 的头部在跑时，其他 scope 的头部 `canRun` 只查自己的数组，立即放行；`resumePausedMutations` 对所有 scope 的暂停突变统一 `Promise.all` 扇出（`mutationCache.ts:372-380`）。P2 实测三突变布局 `A1(失败)→A2`、`B1`：早期里程碑为 `resume-start:A1`、`resume-start:B1` 并发；A1 的 `cache-settled:n1:err` 之后才 `resume-start:A2`；`resume-end:B1` 与 A 链并行出现；最终 `A1=error, A2=success, B1=success`。
- **无 scope：** `canRun` 恒 true、`runNext` 直接 resolve（`mutationCache.ts:237-241,259-261`），与所有 scope 队列并行（现有测试 `mutation.test.tsx:848-967` 覆盖「无 scope 并行」「各 scope 内串行、scope 间并行」的精确交错）。

---

## 4. 调用方可依赖的顺序保证与责任边界

### 4.1 框架当前提供的保证（有源码与测试/探针支撑）

| # | 保证 | 依据 |
|---|------|------|
| G1 | 同一 `scope.id` 内，`mutationFn` 的**实际调用顺序**等于突变入队顺序（即 `mutate`/`build` 调用顺序；恢复后等于持久化数组顺序，而该顺序来自原会话 cache 插入序） | `mutationCache.ts:167-179,227-242`；`hydration.ts:254-259,317-327`；探针 P1 |
| G2 | 同 scope 内，后一个突变的 `mutationFn` 不会在前一个突变**完全 settle 之后的回调链与状态派发完成之前**启动（晋升发生在 `finally` 且在 `error/success` dispatch 之后） | `mutation.ts:372-406,408-468`；P1 里程碑先后断言 |
| G3 | 前一个突变失败（含重试耗尽）不中止同 scope 队列；后继按序执行 | `mutation.ts:461-468` + `mutationCache.ts:251-262`；P1/P2 |
| G4 | 不同 `scope.id` 的队列相互独立、可并发；无 scope 突变立即并行 | `mutationCache.ts:227-262`；P2；`mutation.test.tsx:890-967` |
| G5 | 恢复执行复用持久化的 `variables` 与 `context`，不重跑 `onMutate`；回调收到的 context 与原 `onMutate` 返回值一致（可序列化前提下） | `mutation.ts:263-272,336-365`；`hydration.test.tsx:576-683`；P1/P6 |
| G6 | 重复/并发触发 resume（`resumePausedMutations` 多次、online/focus 事件与手动调用重叠）不会让同一恢复突变重复执行 `mutationFn`；资格判定是最终闸门 | `retryer.ts:183-188,206-220,295-312`；P3；现有测试 `mutation.test.tsx:710-769` |
| G7 | 恢复入口的结算语义：`QueryClient.resumePausedMutations()` 在线时返回的 promise 在所有被恢复突变 settle 后 resolve（每个内部 `continue().catch(noop)`，不会因单个失败而 reject）；离线时立即 resolve | `queryClient.ts:847-852`；`mutationCache.ts:372-380` |
| G8 | 持久化快照中突变的 `scope.id`、`mutationKey`、`meta`、完整 state（含 context/variables/submittedAt/failureCount）跨 JSON 往返保留 | `hydration.ts:80-85,120-127`；`hydration.test.tsx:969-998`（scope 脱水/水合）、`:871-912`（meta）；P1 |

### 4.2 框架不提供、需要调用方承担的责任

| # | 边界 | 说明与建议 |
|---|------|-----------|
| R-resp-1 | **函数型配置不持久化** | `mutationFn`、所有回调、`retry/retryDelay`、`networkMode`、`gcTime` 都不在快照里（`hydration.ts:80-85` 只挑 key/state/meta/scope）。重载后这些来自 `new QueryClient({ defaultOptions: { mutations } })`、`queryClient.setMutationDefaults(key, …)` 或 `hydrate(…, { defaultOptions: { mutations } })`。官方文档明确要求「we need a default mutation function so that paused mutations can resume after a page reload」（`mutations.md:367-372`）。若原会话靠 `useMutation({ retry: 3, networkMode: 'always' })` 配置，新会话未重新注册，则恢复突变按 `execute` 里的 `retry ?? 0`（`mutation.ts:330`）与默认 `'online'` 运行。 |
| R-resp-2 | **组件级回调不跨重载** | 重载后的 `useMutation` observer 与恢复的 Mutation 无附着关系（P5）。写在组件 `useMutation({ onError })` 里的乐观回滚、toast、导航，对恢复后 settle 的突变不会触发。跨会话必须生效的副作用应放在 `new MutationCache({ onError, onSettled, … })` 或 `setMutationDefaults(key, { onError, … })` 中——这些回调随 client 重建并收到持久化 context（P6 已验证 cache 级回滚可行）。 |
| R-resp-3 | **默认只持久化暂停中的突变** | 谓词默认 `state.isPaused`（`hydration.ts:209-211`）。若崩溃/关页时某突变正在 `mutationFn` 执行中（`pending + isPaused:false`），它不会被保存，重载后不会自动重放。若业务用自定义 `shouldDehydrateMutation` 把 in-flight pending 也纳入，则恢复时 `continue → execute(variables)` 会**再次调用 `mutationFn`**（`mutation.ts:243-272` 的 JSDoc 明确此路径），即 at-least-once；`mutationFn` 必须幂等（建议带业务幂等键）。 |
| R-resp-4 | **持久化写入是事件触发、fire-and-forget** | save 的 rejection 只 `console.error/warn`（`persist.ts:193-202`）；没有「写入确认后才允许 resume/提交」的协议。节流 persister 合并写入（见 2.1-7）。业务不能把存储当作事务日志；关键顺序需要服务端幂等/去重兜底。 |
| R-resp-5 | **失败不中止队列是有意语义，不是可配置策略** | 框架没有 `stopOnError`/scope 失败传播。若业务要求「第 1 个失败则同作用域后续全部取消」，需自行实现：在 cache/默认 `onError` 中按 scope 找到后续突变并 `mutationCache.remove(m)`（会把它从 scope 数组摘除，`mutationCache.ts:186-208`）；注意当前 `Mutation` 未把 retryer 的 `cancel` 暴露为公开方法，remove 主要是移出缓存/队列并销毁 GC 定时器，已挂起的 retryer 不会被主动 cancel（`Removable.destroy` 仅清定时器），边缘场景需自行验证。更稳妥的建模是把「必须整体成功的一组变更」做成**单个 mutationFn 内的顺序事务**。 |
| R-resp-6 | **顺序保证是单客户端、单标签页、单 `MutationCache` 实例内的** | `#scopes` 是内存 Map；`query-broadcast-client-experimental` 同步的是查询缓存，不复制 mutation 作用域队列。多标签页同时离线提交同一 `scope.id` 时，各标签页各自 FIFO，服务端看到的跨标签顺序无保证。需要跨标签/跨设备顺序时要引入服务端排序或分布式锁。 |
| R-resp-7 | **`hydrate` 不去重** | 对同一 `DehydratedState` 重复调用 `hydrate`（或恢复逻辑被执行两次且未做 once 守卫）会重复 build 突变、重复入队，resume 时可能重复执行。`PersistQueryClientProvider` 用 `didRestoreRef` 守卫了恢复只做一次（`PersistQueryClientProvider.tsx:42-53`）；直接使用 `hydrate`/`persistQueryClientRestore` 的业务应自行保证只恢复一次。 |
| R-resp-8 | **UI 状态与恢复队列脱节** | 恢复的突变没有 observer，挂载的 `useMutation` 对同一 `mutationKey` 显示 `idle`（P5）；若产品要展示「离线队列中还有 N 条待提交/进行中」，需直接读 `mutationCache.getAll()`/`findAll` 并自行订阅 cache 事件（devtools 即如此）。 |

### 4.3 对「原先乐观更新能否继续成立」的分层判定

把「乐观更新」拆成四层，答案不同：

1. **乐观写入的查询数据：能保留。** `queryClient.setQueryData` 写入的查询是 `status:'success'`，默认脱水包含所有 success 查询（`hydration.ts:219-221,273-280`），随同一持久化快照恢复。P6 实测：快照含 1 query + 1 mutation，hydrate 后立即读到含乐观新条目的数据。
2. **乐观写入对应的提交顺序：能保留。** 同 scope FIFO 跨 JSON/重载保持（G1/G2）。
3. **回滚所需的上下文：能保留并可达。** `context.previousData` 随 mutation state 持久化，恢复后送达 cache/默认回调（G5；P6 中 cache `onError` 拿到 `{items:[{id:1,comment:'server-old'}]}` 并 `setQueryData` 回滚，最终查询数据精确回到旧值）。
4. **原组件里的回滚动作本身：不能自动续跑。** 组件级 `onError` 不跨重载（R-resp-2，P5）。因此：
   - 若应用按官方离线示例把 `mutationFn`/成功提示放在 `setMutationDefaults`，并在 Provider `onSuccess` 里 `resumePausedMutations().then(() => invalidateQueries())`（`examples/react/offline-tanstack-router/src/App.tsx:35-65`），则恢复后的终态会由「服务端重新拉取」收敛——即使某次恢复执行失败、全局没有回滚，`invalidateQueries` 与重连后的 `queryCache.onOnline()`（`queryClient.ts:113-118`）也会用服务端数据覆盖乐观值。该示例的组件内 `onError` 回滚（`$movieId.tsx:56-61`）只在**同一会话内**该 observer 仍附着时有效。
   - 若业务希望「重载后恢复执行失败也精确回滚到 context 快照」，应把回滚逻辑下沉到 `new MutationCache({ onError })` 或 `setMutationDefaults(key, { onError })`（P6 证明这是当前代码即可靠工作的模式），并确保 context 可序列化、mutationFn 幂等。

---

## 5. 风险与瑕疵清单（按与本问题的相关度排序）

- **R1（中等，事件/快照语义抖动；标准链路无数据丢失）：恢复扇出的虚假 `continue`。**
  位置：`mutation.ts:340-342`（restored 分支无条件 `onContinue()`）配合 `retryer.ts:302-312`（`start` 在 `canStart()` false 时立即 `pause` 并 `onPause`）。
  现象：每个「恢复后仍排队/仍离线」的突变在恢复瞬间产生 `continue(isPaused=false)` 紧接 `pause(isPaused=true)` 两个事件（P1 事件流第 2-5 行；P4 快照序列 `[[2],[],[2],[2],[],[]]`，其中第二个 `[]` 就是 n2 虚假 continue 瞬间默认脱水的结果）。
  影响面：① 自定义 `mutationCache.subscribe` 审计/UI 会看到瞬时「未暂停」；② 自定义、非节流或同步立即写的 persister 若在该事件上脱水落盘，可能写入缺少排队突变的快照——虽然同一同步扇出末尾的 `pause` 事件会再产生完整快照且「最后一次写」通常胜出，但异步存储的写入完成顺序不受控时存在理论上的旧/缺快照覆盖窗口；③ 与新建提交路径不对称——新建排队突变的事件序列只有 `pending(isPaused=true)` 与 `pause`，现有测试 `mutation.test.tsx:771-810` 明确断言排队突变不会发出 `isPaused:false`。
  为什么官方链路安全：`PersistQueryClientProvider` 在 restore 的 `.then(onSuccess)` 中才调用 resume，而持久化订阅在 `setIsRestoring(false)` 触发的下一次 effect 中才安装（`PersistQueryClientProvider.tsx:44-67`）；独立使用 `persistQueryClient()` 时订阅在 restore 完成后立即安装（`persist.ts:243-248`），但随包 persister 的节流以最新参数合并（`asyncThrottle.ts:39-60`），同步扇出内的中间快照不会单独成为最终写入。
- **R2（设计边界，非缺陷）：组件回调/observer 不跨恢复。** 见 R-resp-2 与 P5。这是「无头恢复突变」架构的直接结果，文档的恢复范式（defaults + 全局回调 + invalidate）正是围绕它设计的。
- **R3（设计边界）：默认脱水只覆盖 `isPaused`。** 见 R-resp-3；in-flight 突变的恢复重放要求幂等。
- **R4（低）：`resumePausedMutations` 只拾取 `state.isPaused===true` 的突变**（`mutationCache.ts:373`）。若某个持久化快照恰好来自 R1 的瞬态（把仍 pending 的突变存成 `isPaused:false`），重载后该突变不会被 `resumePausedMutations()` 选中；它仍在 cache/scope 数组中，可被同 scope 前一个突变 settle 时的 `runNext` 选中吗？——`runNext` 的筛选条件也是 `m.state.isPaused`（`mutationCache.ts:256`），所以同样不会选中它；只有直接对该实例调用 `mutation.continue()`（其 `#retryer` 为空且 status pending → 重新 execute）或再次正确 hydrate 才能恢复。触发需要 R1 瞬态快照被实际写入存储（见 R1 影响面②），标准 persister 链路下未观察到。
- **R5（低/运维）：持久化失败仅日志告警**（`persist.ts:148-159,193-202`）；restore 失败会删除旧缓存并 reject，Provider 走 `onError`（`PersistQueryClientProvider.tsx:57-59`）。业务应在 `onError` 中提示用户，避免误以为离线队列仍在。
- **R6（信息）：跨标签页无 scope 协调、`hydrate` 不去重**，见 R-resp-6/7。

---

## 6. 运行验证记录（结论的实证依据）

### 6.1 我执行的验证

由于本工作区是最小依赖安装（仅 `packages/query-core/node_modules` 链接了 `@tanstack/query-test-utils`，其余包无 `node_modules`），我在 `packages/query-core` 内用仓库根的 Vitest 5.0.5 运行了一个**临时探针测试文件**（`src/__tests__/zz-resume-order-probe.test.ts`，验证后已删除），通过真实源码（Vite `@tanstack/custom-condition` 条件直接加载 `src/index.ts`）跑通六个场景；并运行了仓库现有测试套件做基线对照。运行命令形态：

```bash
cd packages/query-core
../../node_modules/.bin/vitest run src/__tests__/zz-resume-order-probe.test.ts \
  --typecheck.enabled=false --reporter=verbose   # 6/6 passed
../../node_modules/.bin/vitest run \
  src/__tests__/mutation.test.tsx \
  src/__tests__/mutationCache.test.tsx \
  src/__tests__/hydration.test.tsx \
  --typecheck.enabled=false                       # 3 files, 98 tests passed
```

为运行持久化包自带测试，我临时创建了 `packages/query-persist-client-core/node_modules/@tanstack/` 下指向 `../../../query-core` 与 `../../../query-test-utils` 的符号链接，运行 `src/__tests__/persist.test.ts`（**14 tests passed**），随后已删除整个临时 `node_modules` 目录。最终 `git status` 干净（除本报告外无任何残留变更）。

### 6.2 探针场景与关键实测输出

- **P1 跨 JSON 往返的三突变同 scope + 首个失败**：离线 spy 下提交 M1/M2/M3（各带 `onMutate` 返回 `{snapshot:'optimistic-snap-N', n}`）→ 断言脱水前三突变均 `pending/isPaused:true` 且原会话 `mutationFn` 零调用 → `dehydrate` + `JSON.stringify/parse` → 新 `QueryClient`（注册 defaults 的 `mutationFn`/回调，`retry:0`）+ `hydrate` + 置在线 + `await resumePausedMutations()`。实测：
  - `DEHYDRATED_ORDER` / `AFTER_HYDRATE` 均为 `[1,2,3]`，scope 全为 `orders`，context 完整；
  - `C2_FN_CALLS [1,2,3]`、`C2_ONMUTATE_CALLS 0`；
  - `FINAL_STATES`：`1:error(boom-1)`、`2:success`、`3:success`，三者 context 仍在；
  - 里程碑断言全部通过：`c2-default-onSettled:1:error` 早于 `c2-fn-start:2`；`c2-default-onSettled:2:success` 早于 `c2-fn-start:3`；`c2-cache-onError:1` 早于 `c2-default-onError:1`；回调收到的 context 为 `{"snapshot":"optimistic-snap-1","n":1}` 等。
- **P2 跨 scope 并行与失败隔离**：布局 `A1(失败)→A2`、`B1`，快照顺序 `A:1,A:2,B:1`。`resumePausedMutations()` 后 5ms 采样里程碑含 `resume-start:A1`、`resume-start:B1`（并发）；完整轨迹 `A1 start → A1 error/cache-settled → A2 start … B1 end …`；最终状态 `A1 error / A2 success / B1 success`，且 `cache-settled:n1:err` 早于 `resume-start:A2`。
- **P3 重复 resume 幂等**：对单个恢复突变 `Promise.all([resumePausedMutations(), resumePausedMutations()])`，defaults `mutationFn` 调用次数 = 1。
- **P4 瞬态脱水快照**：订阅 MutationCache，每次 `updated` 事件用默认谓词重新 `dehydrate`，记录到的突变变量序号快照序列为 `[[2],[],[2],[2],[],[]]`，并断言「队列排空过程中出现过不含任何暂停突变的中间快照」（复现 R1）；最终两突变均 success。
- **P5 新 observer 不附着恢复突变**：hydrate 后 `new MutationObserver(c2, { mutationKey:['order'], onError: hookOnError, onSuccess: hookOnSuccess })` 并订阅，再 resume。实测输出：
  `{"resumeFnCalls":1,"cacheOnErrorCalls":1,"hookOnErrorCalls":0,"hookOnSuccessCalls":0,"observerIdleAfter":true,"restoredStatus":"error","cacheOnErrorCtx":{"previous":"prev-data"}}`。
- **P6 乐观查询 + context 回滚跨恢复**：原会话先 `setQueryData(['order-list'], {items:[{id:1,comment:'server-old'}]})`，再提交带乐观更新（追加 `{id:2,comment:'optimistic-comment'}`）且 `onMutate` 返回 `{previousData}` 的 scope 突变（离线不执行 fn）。快照 `{queries:1, mutations:1}`；新 client 的 cache `onError` 用 context 的 `previousData` 回滚；resume（fn 抛 `server-reject`）后实测 `rollbackValues=[{"items":[{"id":1,"comment":"server-old"}]}]`、查询最终数据精确等于旧值、恢复突变 `status:'error'`。

### 6.3 现有测试基线（当前代码，未改动）

- `packages/query-core/src/__tests__/mutation.test.tsx` 中 `describe('scoped mutations')`（517-811 行）与并行/跨 scope 用例（848-967 行）覆盖：同 scope 严格串行、失焦仍推进、离线不启动且上线后推进、resume 与正在运行的头部重叠时不抢跑、`onMutate` 异步期间排队突变保持 paused、无 scope 并行、多 scope「内串行、间并行」的精确顺序。
- `hydration.test.tsx:576-683` 覆盖「脱水突变 → JSON → 新 client hydrate → resume」且断言 `onMutate` 不重跑、`onSuccess` 收到持久化 context；`:969-998` 覆盖 scope 脱水/水合；`:718-747` 覆盖重试间隙暂停突变的脱水谓词边界。
- `mutationCache.test.tsx:572-610` 覆盖 remove 对 scope 数组的摘除与空 scope 删除。
- `packages/query-persist-client-core/src/__tests__/persist.test.ts` 覆盖突变持久化、事件触发保存、保存错误捕获等（14 tests）。

### 6.4 未覆盖/未验证项（明确声明）

- 未运行 React/Solid/Vue 等框架包的 jsdom 渲染测试与完整 `nx` 测试/类型测试矩阵（本工作区未安装这些包的依赖链接；本次问题的全部排序、资格、上下文、通知逻辑都在 `query-core` 与 `query-persist-client-core`，React 层仅做源码核对 + P5 在 `MutationObserver`（`useMutation` 的直接内核，`useMutation.ts:197-231` 仅薄封装）层面的运行验证）。
- 未做真实浏览器 `localStorage`/`AsyncStorage` 端到端；用 `JSON.stringify/parse` 往返等价验证了序列化对数组顺序、scope、context、state 的保真；节流 persister 的合并行为只做了源码推导，未跑带 fake timer 的集成探针。
- 未验证多标签页广播场景（代码层面该包不涉及 mutation scope 队列）。
- 本任务为诊断分析，未提交代码、未加 changeset；若后续要落地 R1 的修复，应按 `CONTRIBUTING.md` 补回归测试并跑 `pnpm nx run @tanstack/query-core:test:lib` 等检查。

---

## 7. 加强保证的可选方案与代价评估

业务若希望把当前「实现如此、文档半约定」的顺序保证升级为更强的**显式契约**，可选方向如下。按性价比排序：

### 方案 A：消除恢复扇出的虚假 continue/pause 抖动（最小硬化，推荐先做）

- 改动点：`Mutation.execute` 的 restored 分支（`mutation.ts:336-342`）改为先算资格再决定是否派发 continue，例如仅当 `retryer.canStart()` 为 true 时 `onContinue()`；否则保持快照中的 `isPaused:true`，让 `retryer.start()` 的 `pause → onPause` 自然维持暂停态（必要时统一事件语义，使恢复路径与新建排队路径一样「只出现 paused=true」）。
- 收益：消除 R1/R4 的事件与瞬态快照瑕疵；自定义 persister/订阅者无需理解「continue 不代表真的开始」；行为更可预测。
- 代价：**很小**。局部于 `mutation.ts` 一个分支；不改持久化格式、不改公共 API；但会改变恢复期间的事件序列（当前没有测试锁定该序列，P1/P4 是临时探针），需要新增回归测试（恢复多个同 scope 突变时，排队突变在扇出阶段不得出现 `continue + isPaused:false`；且标准 resume 后 FIFO 与结果不变）。需同步检查 `Mutation.continue()` 直接被外部调用的路径与 `hydration` 测试。风险点：要保证「队首且在线」的恢复突变仍被正确翻成 `isPaused:false`（否则 `resumePausedMutations`/GC/UI 会把它当暂停），以及离线恢复时状态收敛正确。
- 对既有恢复/重试行为的影响：**语义不变，只去掉重复/虚假通知**；重试退避 pause、online/focus 唤醒、`runNext` 链均不经过该分支的同一判定结构，影响面可控。

### 方案 B：把 scope 队列作为显式持久化结构，恢复时按 scope 串行编排（中等改动）

- 内容：脱水时输出每个 scope 的有序 id/mutation 引用（或依赖现有 mutations 数组顺序并在 hydrate 后显式建立 scope 队列元数据）；新增「按 scope 启动队首、由 `runNext` 链串行驱动」的恢复编排（`MutationCache` 增加 per-scope resume 锁/链），`resumePausedMutations` 不再对所有暂停突变无差别 `continue()` 扇出，而是只放行各 scope 队首与无 scope 突变。
- 收益：顺序保证从「依赖数组插入序 + 事件时序巧合」升级为「恢复编排器显式保证」；可顺带提供 per-scope 的有序完成 promise（业务可 `await scope.whenIdle()`）；R1 抖动在编排层自然消失。
- 代价与兼容风险：
  - **持久化格式兼容**：旧快照只有扁平 `mutations` 数组（无显式 scope 队列），hydrate 必须能从 `scope.id` + 数组序重建（这正是今天的隐式行为，可做但要写迁移与测试）；
  - **`resumePausedMutations()` 的结算语义被官方示例依赖**：`App.tsx:62-64` 的 `.then(() => invalidateQueries())` 依赖「全部恢复突变 settle」。新编排必须保持该 promise 直到所有 scope 链排空（含失败继续），否则会改变示例/用户代码的时序；
  - 与三条唤醒路径（手动 resume、online 事件、focus 事件）和重试内部 pause（`canContinue` 含 focus）的交互需要重新推导，避免重复驱动或死锁（今天的「所有暂停者都 nudge continueFn + canResume 闸门」是一种宽松但健壮的设计；改成严格链后，任何一环漏掉 `runNext` 都会卡死整条 scope）；
  - 测试面扩大：需要新增恢复顺序、重复 resume、resume 与 online 事件重叠、重试中恢复、hydrate 旧格式等测试；bundle 增量很小（核心代码），但维护复杂度上升。
- 结论：只有当业务确实需要「恢复后严格按提交顺序的可观测编排 / 可等待的 scope 完成」时才值得；当前 G1/G2 已满足绝大多数串行提交诉求。

### 方案 C：引入 scope 失败策略（`stopOnError` / 失败即取消后续）（特性级，语义破坏性）

- 内容：给 `MutationScope`/`MutationOptions` 增加失败传播策略；某个 scope 头部失败（重试耗尽）后，自动移除/取消同 scope 后续排队突变，并向其观察者/回调通知「因前序失败而跳过」。
- 收益：满足「一组有依赖的写操作要么全序成功、否则不执行后续」的业务（如先创建订单再扣款）。
- 代价：
  - **与现有有意语义冲突**：当前队列把每个突变视为独立用户动作，失败仍推进（G3），且现有 scope 测试与文档（`mutations.md:399`「will automatically resume once their time in the queue has come」）描述的就是「排队等待、依次执行」，不包含失败中止；这是 breaking 的行为变化，需要新 opt-in 选项与 changeset/文档；
  - 需要把 retryer cancel 能力接到 `Mutation`（当前 `Mutation` 没有公开 cancel，`MutationCache.remove` 不取消在途 retryer），并定义「已在 `onMutate` 执行、乐观更新已落缓存」的排队突变被取消时的 context/回滚语义；
  - 与重试交互复杂：头部还在重试时算不算「已失败」？建议只在重试耗尽后触发。
- 更便宜的替代：业务用方案 R-resp-5 的应用层 `onError` + `mutationCache.remove`，或把依赖链合并为单个 mutationFn。

### 方案 D：可序列化的操作定义注册表 / 重放日志（大改，不建议为本案采用）

- 内容：要求每个持久化 mutation 带稳定 `mutationKey`，应用注册与 key 对应的 `mutationFn`/回调工厂（类似今天的 `setMutationDefaults`，但扩展到 `onError` 回滚等），框架在恢复时按注册表重建完整 options；或持久化「操作日志 + 补偿动作」。
- 收益：把 R-resp-1/2 的责任从「文档约定」变成「框架托管」，组件级回滚也能跨重载。
- 代价：函数永远无法被通用序列化；注册表是应用架构约束（TanStack 目前刻意保持 core 不感知业务定义）；需要版本/buster 迁移、缺失注册时的降级、防止 `onMutate` 重复乐观应用（今天「恢复跳过 onMutate、复用 context」的设计恰好避免了这一点，改成重放 onMutate 反而会重复写乐观数据）；对 bundle 与核心抽象影响大。**推荐在应用层用「cache 级回调 + 持久化 context + resume 后 invalidate」组合解决，而非改框架。**

### 方案 E：跨标签页/跨设备顺序协调（超出本问题范围）

- 需要 BroadcastChannel + 存储锁/leader 选举或服务端排序；仓库已有 `query-broadcast-client-experimental` 可参考但它不同步 mutation 队列。代价是新协调层、状态一致性与测试成本，且会改变离线提交的本地即时性。单标签页场景不需要。

### 对业务的落地建议（不改框架即可获得的最强保证）

1. 所有带顺序依赖的离线写都显式使用同一 `scope.id`（如 `scope: { id: \`order:${orderId}\` }`），并接受 G1-G7 的保证；不要依赖时间戳或 `Promise.all` 顺序。
2. 在创建 `QueryClient` 时用 `new MutationCache({ onError, onSettled })` 或 `queryClient.setMutationDefaults(mutationKey, { mutationFn, retry, onError 回滚 })` **重新声明全部恢复所需函数**，回滚逻辑消费回调第三参 `context`（P6 模式）；context 只放可序列化快照。
3. `PersistQueryClientProvider` 的 `onSuccess` 中 `await queryClient.resumePausedMutations()` 后再 `invalidateQueries()`（沿用官方示例，并可把返回 promise 接住用于上报）；离线启动时 `resumePausedMutations` 会立即 resolve，重连后的 `mount` online 订阅会再次恢复并 `queryCache.onOnline()` 触发查询刷新。
4. 要求服务端对写操作做幂等（客户端生成幂等键放入 variables/meta），以覆盖 R-resp-3 的 at-least-once 重放与 R-resp-4 的存储不确定性。
5. 若需要向用户展示离线队列，订阅 `mutationCache` 并按 scope 数组 + `state.status/isPaused` 派生队列视图；不要依赖 `useMutation` 的结果反映恢复突变。
6. 若团队愿意改框架，优先落地**方案 A**（小、安全、直接消除诊断中唯一的代码级瑕疵 R1），并补一个「恢复多 scope 排队事件序列」回归测试；方案 B/C 仅在出现明确的强编排/失败传播需求时再立项。

---

## 8. 关键源码索引

| 主题 | 位置 |
|---|---|
| scope 队列存储与入队/摘除 | `packages/query-core/src/mutationCache.ts:125,128-133,167-208` |
| 作用域资格 `canRun` | `packages/query-core/src/mutationCache.ts:220-242` |
| 结算后推进 `runNext` / 批量恢复 `resumePausedMutations` | `packages/query-core/src/mutationCache.ts:244-262,367-380` |
| `Mutation.continue`（retryer 续跑或恢复后重新 execute） | `packages/query-core/src/mutation.ts:242-272` |
| `Mutation.execute`（restored 跳过 onMutate、回调顺序、finally runNext） | `packages/query-core/src/mutation.ts:274-469` |
| 状态 reducer（pending/continue/pause/success/error）与通知 | `packages/query-core/src/mutation.ts:471-539` |
| Retryer 资格/暂停/启动/重试链 | `packages/query-core/src/retryer.ts:91-100,183-220,242-313` |
| online 状态单例与事件 | `packages/query-core/src/onlineManager.ts:15-42,96-119` |
| 突变脱水（含 scope/state/context）与默认谓词 | `packages/query-core/src/hydration.ts:80-85,115-127,203-211,245-283` |
| 突变水合（只 build 不 resume） | `packages/query-core/src/hydration.ts:306-327` |
| 持久化 restore/save/subscribe | `packages/query-persist-client-core/src/persist.ts:125-160,169-224,232-251` |
| 节流 persister 最新参数合并 | `packages/query-async-storage-persister/src/asyncThrottle.ts:33-60` |
| Client mount 的 online/focus 自动恢复 | `packages/query-core/src/queryClient.ts:97-135,835-852` |
| mutation 默认选项合并（defaults  precedence） | `packages/query-core/src/queryClient.ts:1138-1163` |
| React Provider 恢复→onSuccess→订阅时序 | `packages/react-query-persist-client/src/PersistQueryClientProvider.tsx:33-67` |
| Provider 挂载 `client.mount()` | `packages/react-query/src/QueryClientProvider.tsx:67-79` |
| `useMutation` observer 生命周期 | `packages/react-query/src/useMutation.ts:193-231` |
| Observer 附着条件与 per-call 回调 | `packages/query-core/src/mutationObserver.ts:131-137,151-157,217-232,250-320` |
| scope 公共类型与文档契约 | `packages/query-core/src/types.ts:1828-1837,1978-1986`；`docs/framework/react/guides/mutations.md:397-410` |
| 官方持久化+恢复+默认 mutationFn 范式 | `docs/framework/react/guides/mutations.md:330-393`；`examples/react/offline-tanstack-router/src/App.tsx:18-71`；`examples/react/offline-tanstack-router/src/routes/$movieId.tsx:29-67` |

> 备注：本报告中的运行轨迹来自上述临时探针在 `e7916a9` 代码上的真实执行（Vitest 5.0.5，jsdom 环境配置沿用包内 `vite.config.ts`）；探针文件与临时依赖链接均已清理，工作区仅新增本报告。
