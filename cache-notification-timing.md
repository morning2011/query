# TanStack Query 缓存通知时序分析

基于本仓库 `packages/query-core` 与各适配器（react / preact / solid / vue / svelte / angular / lit）的实际代码。行号对应当前 `main`（e7916a9）。

## 1. 一次查询更新中，三层状态各自何时可见

以一次 fetch 成功为例（`Query.fetch` 的 promise 回调里调用 `this.setData(data)`，`packages/query-core/src/query.ts:890`），时序如下：

### 1.1 缓存层：`query.state` —— 同步可见

`Query.#dispatch`（`query.ts:961-1045`）先执行 `this.state = reducer(this.state)`（`query.ts:1034`）。**状态写发生在 dispatch 的同一同步执行帧内**，之后任何 `query.state`、`queryClient.getQueryData()`、`queryCache.find()` 的读取都已经是新值。缓存可见性不经过任何调度器。

### 1.2 观察者层：`observer.getCurrentResult()` —— 同步可见

状态写完后，`#dispatch` 进入 `notifyManager.batch(...)`（`query.ts:1036-1044`），在**同一个同步帧**内：

- 对每个 observer 调 `observer.onQueryUpdate()` → `updateResult()`（`queryObserver.ts:763`）→ `createResult()` 重算结果，写入 `#currentResult`（`queryObserver.ts:781`）。
- 然后 `#cache.notify({ type: 'updated', ... })` 同步调用所有 cache 订阅者（`queryCache.ts:362-368`，`listeners.forEach(listener => listener(event))` 是直接同步调用）。

因此 `observer.getCurrentResult()` / `getOptimisticResult()` 在 dispatch 返回后即反映新状态。React 的 `useSyncExternalStore` 的 `getSnapshot` 是 `() => observer.getCurrentResult()`（`packages/react-query/src/useBaseQuery.ts:126`），**快照是惰性读取的**，渲染发生时永远读到最新已提交结果。

### 1.3 组件订阅层：`onStoreChange` —— 延迟到下一个宏任务

组件这一层的延迟不是 core 强制的，而是适配器包了一层 `notifyManager.batchCalls`：

```ts
// react-query/src/useBaseQuery.ts:115（preact-query/src/useBaseQuery.ts:116 相同）
observer.subscribe(notifyManager.batchCalls(onStoreChange))
```

`batchCalls`（`notifyManager.ts:87-95`）把每次调用转为 `schedule(...)`。`schedule`（`notifyManager.ts:37-45`）在 batch 事务内只入队；事务外的每次调用各自走一次 `scheduleFn`。随后 `flush`（`notifyManager.ts:46-58`）在最外层 batch 退出时，把整队回调交给 `scheduleFn` 执行——默认是 `systemSetTimeoutZero`，即 `setTimeout(cb, 0)`（`notifyManager.ts:19`、`timeoutManager.ts:258-260`）。

所以 React 组件的 `onStoreChange`（进而触发重渲染）**最早在 dispatch 之后的一个宏任务**才执行。三层可见性汇总：

| 层 | 读取方式 | 何时可见 |
|---|---|---|
| 缓存 `query.state` | 任意同步读 | dispatch 同一同步帧 |
| 观察者 `#currentResult` | `getCurrentResult()` / `getOptimisticResult()` | dispatch 同一同步帧 |
| cache/observer 原始订阅回调 | `queryCache.subscribe(fn)` 的 `fn` | dispatch 同一同步帧（core 直接同步调用） |
| React/Preact 组件重渲染 | `useSyncExternalStore` 的 `onStoreChange` | 下一个宏任务（默认 `setTimeout(0)`），经 `batchCalls` 入队 |

对比：vue（`vue-query/src/useBaseQuery.ts:195` 直接 `observer.subscribe(result => updateState(...))`）、svelte（`createBaseQuery.svelte.ts:86`）、angular（`inject-base-query.ts:77`）的订阅回调**不经 `batchCalls`**，在 dispatch 同步帧内就写入框架的响应式状态，之后的渲染调度交给框架自己。solid 在客户端订阅里用 `queueMicrotask` 触发 resource refetch（`solid-query/src/useBaseQuery.ts:203`）。**同一 core，各适配器选择的通知时机不同**——这正是适配新框架时需要显式决策的点。

### 1.4 嵌套批处理的完成 ≠ 通知执行

`batch`（`notifyManager.ts:69-81`）用 `transactions` 计数支持嵌套：内层 batch 退出只减计数，**只有最外层退出才调 `flush()`**。但 `flush()` 本身也**不同步执行**队列——它把队列整体摘下（`queue = []`）后用 `scheduleFn` 安排执行：

```ts
// notifyManager.ts:46-58
const flush = () => {
  const originalQueue = queue
  queue = []
  if (originalQueue.length) {
    scheduleFn(() => {
      batchNotifyFn(() => { originalQueue.forEach(cb => notifyFn(cb)) })
    })
  }
}
```

因此"最外层 batch 完成"与"通知实际执行"在默认配置下相差一个宏任务，**不是同一时点**。两个推论：

- batch 的同步返回值（如 `queryClient.invalidateQueries` 内部 `notifyManager.batch` 的返回）不意味着组件已收到通知。
- `flush` 先摘队再调度，意味着 flush 之后、调度回调执行之前发生的新 dispatch 会进入**新队列、新一轮调度**，不会丢失，也不会被并入正在等待执行的那一批。

三层可插拔点（`notifyManager.ts`）：`setScheduler` 决定**何时**执行一批（默认宏任务）；`setBatchNotifyFunction` 决定整批用什么框架原语包裹（JSDoc 示例是 solid 的 `batch`，`notifyManager.ts:113-121`）；`setNotifyFunction` 包裹**每一个**通知（测试里用来包 `act`，`react-query/test-setup.ts`）。

## 2. 改调度方式的影响：立即执行 / 微任务 vs 现有宏任务

### 2.1 合批窗口

现有 `setTimeout(0)` 的合批发生在两处：

1. **显式 `batch` 内**：`QueryClient` 的批量 API（`queryClient.ts:350,402,429,468,499,548`）、`QueryCache.clear/onFocus/onOnline`、`QueriesObserver.#setQueries`（`queriesObserver.ts:154`）等把多次 dispatch 包进一个事务，整批只产生一次调度。
2. **单次 dispatch 内**：`#dispatch` 自身的 `batch` 把"N 个 observer 的通知 + cache 通知"合并为一次 `setTimeout`。

注意：**两个独立宏任务/微任务里的两次 dispatch 并不会被 core 自动合并**（事务外 `schedule` 每次各自调度一次）。跨 dispatch 的渲染合并不靠 notifyManager，React 18+ 靠自动批处理，其他框架靠自己的响应式调度。

- **改成立即执行**（`setScheduler(cb => cb())`）：合批窗口退化为"显式 `batch` 的同步范围"。每次独立 dispatch 都同步触发一轮组件通知，React 中可能落在另一个组件的渲染或 effect 执行期间。
- **改成微任务**（`setScheduler(queueMicrotask)`，JSDoc 里明示的合法用法，`notifyManager.ts:134`）：合批窗口 = 当前同步任务。同一同步帧内的多次 dispatch 仍合并；但 fetch 的 promise 回调本身是微任务，两次相继 resolve 的查询会产生两个微任务 flush——比宏任务的合批粒度细，但仍保证在渲染前执行完。

### 2.2 重入

- **立即执行**下，通知回调（组件 onStoreChange → setState → effect → 又一次 `setQueryData`/dispatch）会**深度优先**地嵌套：内层 flush 在外层通知循环尚未结束时执行。core 对此有一处明确的防御：`#dispatch` 遍历 `this.observers.slice()`（`query.ts:1039`），注释说明就是为了"observer 在被通知时同步退订"的场景。中间状态会被组件看到（例如 `fetch` action 的 `isFetching=true` 和 `success` 的最终态分两次同步渲染），React 18 之前还有 tearing 风险。
- **微任务**下，通知回调引发的新 dispatch 进入新队列、排成新微任务，执行顺序仍是 FIFO，不会嵌套；但**微任务队列没有让出渲染的机会**——如果通知回调持续触发新更新（effect 循环写缓存），微任务链会饿死渲染和输入。宏任务（现状）每轮都让出事件循环，天然提供背压。
- **宏任务**下，重入被拉平为按宏任务轮次的广度优先执行，组件永远不会在 core 的 dispatch 循环内部被回调，core 不需要为重入做更多防御。

### 2.3 适配器能承诺的最终一致性边界

一个适配器能安全承诺的是：

> **每一次已提交的缓存写，最终都会反映到组件渲染；但不承诺每一个中间状态都产生一次渲染。**

这个承诺成立依赖三个同时满足的条件，全部能在代码中指认：

1. **结果重算与状态写同步**：`#dispatch` 内同步完成 `updateResult()`，`#currentResult` 在通知发出前已是新值（`query.ts:1036-1041` → `queryObserver.ts:763-781`）。
2. **快照惰性读取**：组件渲染时通过 `getCurrentResult()`/`getOptimisticResult()` 读**当前**结果，而不是读取通知时附带的旧快照（`useBaseQuery.ts:126`）。通知只是"去重读一次"的信号，被合并掉的只是重复信号。
3. **队列只增不丢**：`flush` 复制并清空队列后调度（`notifyManager.ts:46-58`），调度中的回调引用的是已摘下的数组；新通知进入新队列新调度。没有任何路径丢弃已入队的回调。

### 2.4 为什么不能用"通知次数减少"推断"没有遗漏状态"

上述承诺的反面：如果改动破坏了条件 1–3 中的任何一条，通知次数的观察值会骗人。

- 若某适配器把结果重算也推迟到调度时（违反条件 1），合批后组件读到的是**最后一次**重算的结果——看起来"每次通知都对应最新状态"，但 `select`/`placeholderData` 依赖 `prevResult` 的 memo 链（`queryObserver.ts:686-699`）跳过了中间输入，与逐次重算的结果可能不同（例如依赖上一次 `dataUpdatedAt` 的 placeholder）。通知次数没变，状态语义已变。
- 若把 `setTimeout` 换成**可取消**的调度（如 `requestAnimationFrame` 句柄被新一次调度取消，或 debounce），后到的调度会覆盖先到的——在"快照惰性读取"下最终仍一致，但如果有订阅者依赖通知回调的**副作用**（如 `useMutationState` 里基于每次通知做 diff），被取消的那次通知就是真正丢失的状态。通知次数减少在这里对应真实遗漏。
- `updateResult` 内部的 `shouldNotifyListeners`（`queryObserver.ts:783-817`，tracked props / `notifyOnChangeProps`）是**有意**跳过通知的机制：它跳过的通知对应的结果里，被跟踪的属性确实没变。判断"少通知是否安全"必须落到这个谓词和上面三个条件上，而不是对比通知计数。

验证一个调度改动是否安全，应当断言的是：**任意 dispatch 序列结束后，组件最终渲染的结果等于 `observer.getCurrentResult()`**（最终一致性），以及 **dispatch 同步帧内 `getQueryData`/`getCurrentResult` 已可见**（同步可见性）；而不是断言通知/渲染的次数。

## 附：关键代码位置

| 主题 | 位置 |
|---|---|
| 调度器三件套（schedule/batch/flush、默认 `setTimeout(0)`） | `packages/query-core/src/notifyManager.ts:19,37-58,69-95` |
| 缓存状态同步写 + 同步通知 observer/cache | `packages/query-core/src/query.ts:961-1045` |
| cache 订阅者同步调用 | `packages/query-core/src/queryCache.ts:362-368` |
| observer 结果同步重算 + 通知谓词 | `packages/query-core/src/queryObserver.ts:763-835` |
| React 订阅包装 `batchCalls` + 订阅后补读 `updateResult()` | `packages/react-query/src/useBaseQuery.ts:111-128` |
| 订阅间隙补偿（subscribe 后立即 `updateResult`） | `packages/react-query/src/useBaseQuery.ts:119-120` |
| vue/svelte/angular 同步订阅（无 `batchCalls`） | `packages/vue-query/src/useBaseQuery.ts:195`、`packages/svelte-query/src/createBaseQuery.svelte.ts:86`、`packages/angular-query/src/inject-base-query.ts:77` |
| solid 的微任务使用 | `packages/solid-query/src/useBaseQuery.ts:199-209` |
| 重入防御（`observers.slice()`） | `packages/query-core/src/query.ts:1037-1039` |
| 测试中 `setNotifyFunction(act)` | `packages/react-query/test-setup.ts` |
