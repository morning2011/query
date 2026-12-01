# Selector 错误归属诊断：转换失败后切换查询 / 使用占位数据，错误与展示数据不再对应

- 诊断对象：`TanStack/query` 检出（分支 `task/36`，HEAD `e7916a9e2eb695531fe3aa7bc9983e3bc734889a`，`@tanstack/query-core` 版本 `5.108.4`，浅快照）
- 核心文件：`packages/query-core/src/queryObserver.ts`、`packages/query-core/src/query.ts`、`packages/query-core/src/types.ts`、`packages/react-query/src/useBaseQuery.ts`、`packages/react-query/src/errorBoundaryUtils.ts`
- 诊断日期：2026-12-01
- 结论性质：静态代码追踪 + 可执行探针实测（探针为临时测试，验证后已删除；未改动任何生产代码）

---

## 0. 一句话结论

TanStack Query 里存在**两类所有权不同的错误**：

1. **请求（网络）错误**归 `Query` / `QueryCache` 所有，存放在 `query.state.error`、`fetchFailureReason` 等缓存状态中，只有 `queryFn`/重试链会写入；
2. **数据转换（`select`）错误**归 `QueryObserver` 实例所有，存放在观察者私有的 `#selectError` 槽位里，连同 `#selectResult` / `#selectInput` / `#selectFn` 这组**实例级单槽记忆**一起，在 `createResult` 末尾被**无条件叠加**到最终结果上（`queryObserver.ts:707-714`）。

问题的根因是：这组 selector 状态**不按查询身份（`queryHash` / `Query` 实例）或派生代次（generation）分键**，而结果合并又假设“`#selectError` / `#selectResult` 永远对应当前正在计算的那个 query”。在同一个 observer 跨 `queryKey` 复用、`placeholderData`（尤其是 `keepPreviousData` 函数）重放上一个查询的原始数据、以及 React 渲染期 `getOptimisticResult` 与 effect 期 `setOptions` 交错时，这个假设不成立。

当前快照已经包含一轮局部修复：当 select 阶段 `data === undefined` 时清空 `#selectError` / `#selectInput`（`queryObserver.ts:700-705`），并有 4 个回归测试锁定“切到无数据新查询 / reset 不泄漏”的路径。但**只要新结果通过 `placeholderData` 或新查询自身缓存得到了已定义的 `data`，清空分支就不会执行**，随后覆盖段仍把上一代次的 selector 错误和上一次成功的派生数据贴到新查询的结果上。这就是报告现象的残留根因，并且实测可以稳定复现（见 §1 的 R1–R4）。

因此，最终展示状态是 **Query 缓存网络状态 × Observer selector 记忆/错误 × placeholder 重写** 三者的合并投影，不能把当前查询的 `query.state.status/error`（网络状态）直接当成最终展示状态，也不能把观察者槽位里的旧 selector 错误当成当前查询的请求失败。

---

## 1. 问题序列与可观察失败（含实测证据）

### 1.1 典型应用序列

1. 页面使用一个 `useQuery`（React/Preact）或直接持有一个 `QueryObserver`，`queryKey: ['item', id]`，`queryFn` 成功返回原始数据；`select` 对某些数据形态会抛错（例如校验失败、字段缺失）。
2. 首个 key 的数据到达后，`select` 抛错，结果为 `status: 'error'`、`error` 是 selector 异常；如果该 observer 之前有过一次成功的 select，`data` 会保留上一次派生结果（这是文档与测试固定的“转换失败保留旧派生数据”契约）。页面据此渲染错误条 / 错误边界 / 错误态。
3. 用户切换 `id`：`queryKey` 变化。React 中 observer 实例由 `useState` 持有（`useBaseQuery.ts:95-101`），**跨 key 复用同一个 observer**；核心层 `observer.setOptions({ queryKey: keyB })` 走同一条路径。
4. 新 key 可能：正在请求（`fetchStatus: 'fetching'`）、缓存里已有数据、或 `enabled: false` 不请求；同时配置了 `placeholderData`（静态值，或 `(prevData, prevQuery) => prevData` 形式的 `keepPreviousData`，把**上一个查询的原始数据**当作新 key 的占位）。
5. 此时 observer 为新 key 计算出的结果里，`error` 仍是上一代次的 selector 异常（极端情况下是同一个 `Error` 实例、同一个 `errorUpdatedAt`），`data` 是上一代次的 `#selectResult`（或 `undefined`），并且 `isPlaceholderData` 被覆盖段强制改回 `false`（`queryObserver.ts:713`）。
6. 页面上出现：**错误文案描述的是 A 查询的转换失败，数据区展示的却是 A 的旧派生值 / 占位链产物，而结果表面上属于 B 查询**。调用方若按 `isLoadingError` / `isRefetchError` / `failureCount` / `failureReason` 判断，会把一次成功（或正在进行）的 B 请求误判为请求失败。

### 1.2 可执行复现（本检出实跑）

我在 `packages/query-core/src/__tests__/` 下临时放了一个探针测试（直接使用 `QueryObserver` + fake timers，与所有框架适配器共用的核心路径完全一致），运行结果 **4/4 通过**，并打印每个关键时点的结果快照。探针验证后已删除，工作区除本文档外无改动。以下快照为实际运行输出（`data` 为 `undefined` 时 `JSON.stringify` 省略该键；时间戳来自 vitest fake timer 下的 `Date.now()`，重点看**相对关系**）：

**R1：A 的 select 对坏数据始终抛错 → 切到 pending 的 B，`placeholderData: (prev) => prev`（复用上一查询原始数据），select 引用稳定**

```
R1-A    {"status":"error","error":"TRANSFORM_BOOM_A","isPlaceholderData":false,"isError":true,
         "isLoadingError":true,"isRefetchError":false,"fetchStatus":"idle","isFetching":false,
         "failureCount":0,"failureReason":null,"errorUpdatedAt":1796146466073}
R1-B0   {"status":"error","error":"TRANSFORM_BOOM_A","isPlaceholderData":false,"isError":true,
         "isLoadingError":true,"isRefetchError":false,"fetchStatus":"fetching","isFetching":true,
         "failureCount":0,"failureReason":null,"errorUpdatedAt":1796146466073}   // 与 A 同一时间戳
R1-B1   {"status":"success","error":null,"data":{"selected":2},"isPlaceholderData":false,
         "isError":false,"fetchStatus":"idle", ...}                              // B 真实数据成功且 select 成功后自愈
```

`R1-B0` 就是报告的核心画面：**B 的请求正在飞行（`isFetching: true`），结果却挂着 A 的 selector 错误（同一时间戳），`isLoadingError: true`，占位标记被抹掉，`data` 为 `undefined`**。调用方会认为 B 首次加载失败，而 B 的 `queryFn` 根本还没 settle。

**R2：A 先成功派生 `{selected:1}`，refetch 拿到坏数据后 select 抛错（同查询保留旧派生）→ 切到 pending 的 B 并以函数式 placeholder 复用 A 的最新原始数据，select 与 placeholder 引用均稳定**

```
R2-A1   {"status":"success","error":null,"data":{"selected":1}, ...}
R2-A2   {"status":"error","error":"TRANSFORM_BOOM_REFETCH_A","data":{"selected":1},
         "isPlaceholderData":false,"isLoadingError":false,"isRefetchError":true,
         "fetchStatus":"idle","isFetching":false,"failureCount":0,"failureReason":null,
         "errorUpdatedAt":1796146466090}
R2-B0   {"status":"error","error":"TRANSFORM_BOOM_REFETCH_A","data":{"selected":1},
         "isPlaceholderData":false,"isLoadingError":false,"isRefetchError":true,
         "fetchStatus":"fetching","isFetching":true,"failureCount":0,"failureReason":null,
         "errorUpdatedAt":1796146466090}   // 与 A2 完全相同的错误代次
R2-B1   {"status":"error","error":"TRANSFORM_BOOM_REFETCH_A","data":{"selected":1},
         "fetchStatus":"idle","failureCount":0,"failureReason":null,
         "errorUpdatedAt":1796146466100}   // B 数据到达后 select 再次抛错（新错误实例），data 仍是 A 的旧派生
```

`R2-B0` 中 B 的结果同时包含：A 的 refetch 转换错误、A 第一次成功派生的数据 `{selected:1}`（甚至不是 A 失败时那份原始数据 `{count:99}` 的派生）、B 自己的 `fetching` 状态与 **0 次请求失败**计数。错误、数据、网络计数三者分属三个代次。

**R3：A 经历“成功 → 坏 refetch”后（因结构共享 + 稳定 select 记忆命中，A2 实际仍显示 success，见 §3.4 的记忆化细节）→ 切到缓存中已有坏数据的 B，B 的同一 select 对 B 数据也抛错**

```
R3-A1   {"status":"success","error":null,"data":{"selected":1}, ...}
R3-A2   {"status":"success","error":null,"data":{"selected":1}, ...}   // 输入引用未变 → select 记忆命中，闭包标志未被观察
R3-B    {"status":"error","error":"TRANSFORM_BOOM_ANY_BAD","data":{"selected":1},
         "isPlaceholderData":false,"isLoadingError":false,"isRefetchError":true,
         "fetchStatus":"fetching","isFetching":true,"failureCount":0,"failureReason":null,
         "errorUpdatedAt":1796146466092}
```

`R3-B` 中 `error` 确实是 **B 自己的 select 对 B 缓存数据**抛出的，但 `data` 仍是 **A 的 `#selectResult` `{selected:1}`**。这是“错误与所显示的数据不再对应”最纯粹的形态：错误归 B 的转换，数据归 A 的派生。

**R4：A 的内联 select 首次即抛错（无旧成功派生）→ 切到 pending 的 B，使用静态占位 `{count:0}`，B 的内联 select 也抛错**

```
R4-A    {"status":"error","error":"TRANSFORM_BOOM_A","isPlaceholderData":false,"isLoadingError":true,
         "isRefetchError":false,"fetchStatus":"idle","failureCount":0,"failureReason":null,
         "errorUpdatedAt":1796146466084}
R4-B0   {"status":"error","error":"TRANSFORM_BOOM_B","isPlaceholderData":false,"isLoadingError":true,
         "isRefetchError":false,"fetchStatus":"fetching","isFetching":true,"failureCount":0,
         "failureReason":null,"errorUpdatedAt":1796146466084}
```

`R4-B0` 对应已提交测试 `queryObserver.test.tsx:581-598` 固定的契约（placeholder 上 select 抛错时 `isPlaceholderData=false`、`data=undefined`），但它暴露了调用方视角的不可区分性：**“占位数据转换失败”与“B 的首次请求失败”在结果标志上完全同形**（都是 `status:'error' + isLoadingError:true + data:undefined`）。

---

## 2. 代码事实：观察者错误状态的归属

### 2.1 `Query` / `QueryCache`：只拥有请求（网络）状态

`QueryState` 中与错误相关的字段全部描述 `queryFn`/重试链（`packages/query-core/src/query.ts:61-89`）：

- `status` / `error` / `errorUpdatedAt`
- `fetchFailureCount` / `fetchFailureReason`
- `data` / `dataUpdatedAt` / `dataUpdateCount` / `errorUpdateCount`

这些状态只由 `Query.#dispatch` 的 action 写入：

- 请求成功 → `setData(data)`（`query.ts:890`）→ reducer `'success'`（`query.ts:988-1004`）：写入 `successState`，并对非 manual 更新**清零** `fetchFailureCount: 0`、`fetchFailureReason: null`；
- 请求失败 → `#dispatch({ type: 'error' })`（`query.ts:919-922`）→ reducer `'error'`（`query.ts:1005-1020`）：写 `error`、`errorUpdatedAt: Date.now()`、累加 `fetchFailureCount`、置 `fetchFailureReason`、`status: 'error'`；
- 重试中的失败只走 `'failed'`（`query.ts:862-864`、`966-971`）更新计数与原因。

**`select` 从不运行在 `Query` 内部**：selector 抛错不会写入 `query.state`，不会产生 cache `updated`/`error` 事件，不会触发 `QueryCache` 订阅者或 DevTools 里的 query 错误，也不会调用 cache config 的 `onError`。DevTools 面板读取的是 `QueryCache` 中的 `Query` 状态，因此 selector 错误在 DevTools 的 query 错误视图里根本不存在——它只存在于 observer 的结果里（`updateResult` 会发 `observerResultsUpdated` 缓存通知，`queryObserver.ts:830-833`，但 DevTools 当前并不把 observer 派生错误当作 query error 展示）。

### 2.2 `QueryObserver`：拥有派生（select）状态与最终结果

观察者实例上的相关私有槽位（`queryObserver.ts:63-84`）：

```ts
#currentQuery: Query<...>          // 当前观察的 Query（#updateQuery 切换）
#currentQueryInitialState         // 切换时快照，用于 isFetchedAfterMount
#currentResult                    // 最近一次结果（useSyncExternalStore 的 snapshot）
#currentResultOptions             // 产出该结果所用的 options（placeholder 记忆化要比对）
#selectError: TError | null       // ★ 最近一次 select 抛出的错误（观察者级单槽）
#selectFn?: ...                   // ★ 最近一次执行的 select 引用
#selectInput?: unknown            // ★ 最近一次进入 select 的输入（注意：失败前也会赋值）
#selectResult?: TData             // ★ 最近一次“成功”的 select 输出
#lastQueryWithDefinedData?: Query // 最近一个 state.data !== undefined 的 Query（placeholder 函数入参）
```

`createResult(query, options)`（`queryObserver.ts:588-756`）是所有结果的唯一构造点，被四条路径调用：构造函数里的 `setOptions`（`queryObserver.ts:102` → `245`）、后续 `setOptions`（`245`）、Query 更新回调 `onQueryUpdate → updateResult`（`861-867`）、以及框架适配器渲染期的 `getOptimisticResult`（`292`）。

其合并顺序对本诊断至关重要：

1. **复制缓存状态**：`let newState = { ...state }`（`610`）；`_optimisticResults` 时可能用 `fetchState(state.data, query.options)` 注入乐观的 `fetchStatus`（`615-632`）。
2. **先取网络错误/状态**：`let { error, errorUpdatedAt, status } = newState`（`634`）。此刻 `error/status` 是**当前 `query` 的请求状态**。
3. **默认数据是原始缓存数据**：`data = newState.data`（`637`）。
4. **placeholder 重写**（`641-680`）：仅当 `options.placeholderData !== undefined && data === undefined && status === 'pending'`：
   - 记忆化占位：`prevResult?.isPlaceholderData && options.placeholderData === prevResultOptions?.placeholderData` 时，`placeholderData = prevResult.data`（已是 selected），`skipSelect = true`（`649-656`）；
   - 否则调用函数式 placeholder，入参是 `this.#lastQueryWithDefinedData?.state.data` 及其 Query（`659-667`）——**这个“上一个有数据的 Query”在 selector 失败时仍会更新**，因为 `updateResult` 只检查 `this.#currentQuery.state.data !== undefined`（`772-774`），而 selector 失败不影响 Query 的成功数据；
   - 产出非 undefined 后：`status = 'success'`，`data = replaceData(options.select && !skipSelect ? this.#selectInput : prevResult?.data, placeholderData, options)`（`671-677`），`isPlaceholderData = true`（`678`）。
5. **select 派生与记忆**（`684-705`）：
   - 记忆命中条件 `data === this.#selectInput && options.select === this.#selectFn`（`686`）→ 直接 `data = this.#selectResult`，**不执行 select**；
   - 否则 `try`：先存 `#selectFn`、**把 `#selectInput` 赋为本次输入**（`690-691`），再执行 `data = options.select(data)`，成功后 `replaceData` 并写 `#selectResult`、`#selectError = null`（`692-695`）；
   - `catch` 只做一件事：`this.#selectError = selectError`（`696-698`）。**失败时 `#selectInput` 已指向失败输入，而 `#selectResult` 仍是上一次成功输出**——记忆槽的“输入↔输出”不变量在失败后被拆开（R2/R3 的记忆命中正是利用了这一点）。
   - `else if (data === undefined)`（`700-705`，本快照新增的防护，注释写明“a stored select error belongs to previously selected data; once that data is gone (query switch or reset), it must not leak”）：清空 `#selectInput = undefined`、`#selectError = null`。
6. **selector 错误覆盖段**（`707-714`）——缺陷的直接位置：

   ```ts
   if (this.#selectError) {
     error = this.#selectError
     data = this.#selectResult
     errorUpdatedAt = prevResult?.error === error ? prevResult.errorUpdatedAt : Date.now()
     status = 'error'
     isPlaceholderData = false
   }
   ```

   该段**不检查 `#selectError` 属于哪个 query / 哪一代输入**，对本次 `createResult` 计算的任意 `query` 都生效；并把 `data` 无条件回填为观察者级的 `#selectResult`（可能来自另一个 key），同时抹掉占位标记。
7. **标志派生**（`716-751`）：`isPending = status === 'pending'`（用的是覆盖后的 status）；`hasData = data !== undefined`（data 可能是跨代的 `#selectResult`）；`isLoadingError = isError && !hasData`（`744`）、`isRefetchError = isError && hasData`（`747`）；而 `failureCount: newState.fetchFailureCount`、`failureReason: newState.fetchFailureReason`（`735-736`）**直取当前 Query 的网络计数**。于是同一个结果对象里，`error`/`status`/`data` 可能来自 A 代次，`fetchStatus`/`failureCount` 来自 B 代次。

`updateResult`（`763-835`）负责落盘与通知：构造 nextResult → 记录 `#currentResultOptions` → 更新 `#lastQueryWithDefinedData`（`772-774`）→ `shallowEqualObjects(nextResult, prevResult)` 为真则**直接 return，保留旧结果引用**（`777-779`）；否则替换 `#currentResult` 并按 `notifyOnChangeProps` / tracked props / `throwOnError && error 变化` 决定是否通知监听者（`783-819`）。

`#updateQuery`（`837-854`）在 options 解析出的 Query 变化时切换 `#currentQuery`、记录 `#currentQueryInitialState`、迁移 observer 注册，但**不重置任何 `#select*` 槽位**。

`getOptimisticResult`（`281-315`）还有一个渲染期副作用：它用**传入 options 构建出的 query** 调 `createResult`，若结果与 `getCurrentResult()` 浅不等，就把 `#currentResult = result`、`#currentResultOptions = options`（`311-312`）。也就是说 React 渲染新 key 的那一帧，发布到 `useSyncExternalStore` 的快照可能已经是“用 B 的 query 算、但带着 A 的 select 槽位”的混合结果，而此时 effect 里的 `setOptions` 尚未执行、`this.#currentQuery` 可能仍是 A。

### 2.3 框架适配器：薄消费层，但决定错误如何到达页面/边界

React 适配器 `packages/react-query/src/useBaseQuery.ts`：

- observer 实例 `useState` 创建一次、跨 key 复用（`95-101`）；
- 每渲染先 `client.defaultQueryOptions(options)`（`66`），再用 `cache.get(defaultedOptions.queryHash)` 取 `query`（`68-72`）——**切换到尚未构建的新 key 的首次渲染，这个局部 `query` 是 `undefined`**；
- 渲染期 `const result = observer.getOptimisticResult(defaultedOptions)`（`104`）；
- effect 中 `observer.setOptions(defaultedOptions)`（`106-108`）；
- `useSyncExternalStore` 订阅，`getSnapshot` 返回 `observer.getCurrentResult()`（`111-128`）；
- 错误边界闸门 `getHasError`（`136-146`，实现见 `errorBoundaryUtils.ts:95-103`）：

  ```ts
  result.isError &&
  !errorResetBoundary.isReset() &&
  !result.isFetching &&
  query &&
  ((suspense && result.data === undefined) ||
    shouldThrowError(throwOnError, [result.error, query]))
  ```

  默认 `throwOnError = !!suspense`（`queryClient.ts:1119-1120`），普通 `useQuery` 默认不把错误抛给边界，页面直接消费 `result.error`；这正是报告中“页面上的错误与数据不对应”的直达通道。开启 `throwOnError: true` 后，泄漏的 selector 错误可能在新 key 的渲染/重渲染中被 `throw result.error`（`useBaseQuery.ts:145`）抛进错误边界。

- 另有一处所有权不一致值得记录：`ensurePreventErrorBoundaryRetry`（`errorBoundaryUtils.ts:21-53`）在 `throwOnError` 是函数时，用 **`query.state.error`（缓存网络错误；selector 失败时为 `null`）** 求值以决定是否关闭 `retryOnMount`；而 `getHasError` 用 **`result.error`（观察者 selector 错误）** 求值。同一个 `throwOnError` 函数在两条路径上收到的错误所有权不同。

Preact 适配器 `packages/preact-query/src/useBaseQuery.ts` 与 React 同构（`getOptimisticResult` 在 `105`、`setOptions` 在 `108`、`useSyncExternalStore` 在 `112`、`getHasError`/`throw result.error` 在 `137-145`）。Solid / Vue / Svelte / Angular 适配器同样构建在 `QueryObserver` 之上，因此本诊断描述的核心归属问题对所有框架一致，核心修复对所有适配器生效。

---

## 3. 状态变化关系还原：缓存状态 × 派生数据 × 占位结果

引入“代次（generation）”概念：`G = (queryHash, 原始数据引用/更新计数, select 函数引用)`。三个状态存储：

- **C(G)**：`Query` 缓存状态——网络事实；
- **M**：observer 的 select 记忆单槽（`#selectInput/#selectFn/#selectResult/#selectError`）——**不按 G 键控**；
- **P**：`createResult` 内部的 placeholder 投影——由 `options.placeholderData` 与 `#lastQueryWithDefinedData` 即时计算。

### 3.1 同查询内：转换失败保留旧派生（当前契约，正确）

| 步骤 | C（Query A） | createResult 行为 | M 变化 | 输出 |
|---|---|---|---|---|
| A0 挂载 | `status:'pending'`, data `undefined`, fetching | 无数据；select 段跳过；`data===undefined` 清空分支 | 全 null | `pending / error:null / data:undefined` |
| A1 首次成功 | `status:'success'`, data `rawA1`，失败计数清零 | 执行 select 成功 | `input=rawA1, fn=s, result=selA1, error=null` | `success / data:selA1` |
| A2 refetch 成功但数据让 select 抛错 | `status:'success'`, data `rawA2`（新引用），`failureCount:0`、`error:null` | 记忆未命中 → 先写 `input=rawA2` → select 抛 `eA` | `error=eA`；`result` 仍为 `selA1` | 覆盖段：`error=eA, data=selA1, status:'error', isPlaceholderData:false` → `isRefetchError:true`，但 `failureCount:0` |

这正是 `queryObserver.test.tsx:600-650`（“should return stale data if selector throws an error”）与 React `useQuery.test.tsx:734-772`（稳定 select 重渲染不重跑）锁定的行为。**在同一 query 代次内，“错误 + 上一次成功派生数据”是有意契约。**

### 3.2 切到无数据、无占位的新查询（当前已正确防护）

`setOptions({ queryKey: key2 })` → `#updateQuery` 切到 B（pending、无缓存）→ `createResult(B)`：`data = undefined`，placeholder 段不进入，select 段跳过，`else if (data === undefined)`（`700-705`）把 `#selectError` 与 `#selectInput` 清空 → 覆盖段不生效 → 输出干净的 `pending / error:null`。

已由 `queryObserver.test.tsx:652-685`（跨查询不泄漏）、`738-771`（reset 清除）、`32-53`（切走再切回同一 key，缓存数据仍在时 select 重新执行并再次报错）覆盖。**这说明快照的修复思路是“派生输入消失即清除归属”，边界判据是 `data` 是否为 undefined，而不是 query 身份。**

### 3.3 切到带占位的新查询（残留缺陷路径，对应 R1/R2/R4）

B 处于 pending（`C_B.data === undefined`），但 placeholder 段产出了 defined 值，于是 §3.2 的清空分支**不会执行**：

- 静态占位 `P`：占位局部值 `P` defined → `status` 被改回 `'success'`、`isPlaceholderData=true`、`data` 经 `replaceData` 得到占位对象（`671-679`）；
- 函数式占位 `keepPreviousData`：被调用时传入 `#lastQueryWithDefinedData`——它在 A 有原始数据时始终指向 A（`772-774` 不关心 select 是否成功）——于是占位值就是 **A 的最新原始数据 `rawBadA`**；
- 随后 select 段：
  - **记忆命中**：占位投影后的 `data` 与 `#selectInput` 同引用（函数式占位直接返回 A 的原始对象；R2 中 A2 失败前 `#selectInput` 刚被赋为 `rawBadA`），且 select 引用相同 → `data = #selectResult`（A 的旧成功派生），select 不执行、`#selectError` 保留；
  - **记忆未命中**（内联 select 新引用、或占位是不同对象）：对占位输入执行 select；若该输入同样触发转换异常，`#selectError` 被替换为新错误，但 `#selectResult` 依旧是 A 最后一次成功输出；
- 覆盖段无条件把 M 贴到 B 的结果上，并把 `isPlaceholderData` 置 false。

实测快照见 §1.2 的 `R1-B0`、`R2-B0`、`R4-B0`。注意 `R2-B0` 的 `errorUpdatedAt` 与 `R2-A2` 完全相同（`...090`），证明走的是“同一错误实例 + `prevResult.error === error` 沿用时间戳”的记忆复用路径（`710-711`）。

### 3.4 切到自带缓存数据的新查询（残留缺陷路径，对应 R3）

B 在缓存中已有 `rawB`（`queryClient.setQueryData` 或先前访问）：placeholder 段条件不满足（`data !== undefined`）；select 对 `rawB` 执行。若 B 的 select 也抛错，`#selectError` 更新为 B 的错误，但覆盖段回填的 `data` 仍是观察者级 `#selectResult`（A 的派生）。`R3-B` 实证了错误归 B、数据归 A 的组合。

另外 R3 的 `R3-A2` 展示了记忆化与闭包的一个交互：A 的 refetch 返回内容深度相等的新对象，`replaceEqualDeep` 结构共享使 `query.state.data` 保持旧引用（`query.ts` success 路径经 `setData → replaceData`），于是 `data === #selectInput` 记忆命中，select 根本不重跑，测试里后改的 `bad` 闭包标志未被观察到，A2 仍为 success。这是 `queryObserver.test.tsx:454-519` 等记忆化契约的正常行为，但它说明**记忆槽同时承担“跳过执行”和“错误/结果归属”两种职责，跨代复用时风险被放大**。

### 3.5 React 渲染时序的放大作用

在 `useBaseQuery` 中，一次 key 切换的渲染顺序是：

1. 渲染体执行：`cache.get(hashB)` 多半得到 `undefined`（B 尚未 build）；
2. `observer.getOptimisticResult(optsB)`：内部 `cache.build` 出 B，并用 **B 的 query** 调 `createResult`，完成 §3.3/3.4 的混合计算，且因结果浅不等而把 `#currentResult` 移到混合结果（`queryObserver.ts:311`）；
3. `useSyncExternalStore` 的 getSnapshot 读到该混合结果并渲染；`getHasError` 因局部 `query === undefined`（`useBaseQuery.ts:68-72` 与 `99` 的 `query &&`）在这一帧不抛边界；
4. commit 后 effect `observer.setOptions(optsB)`：`#updateQuery` 切换 `#currentQuery` 到 B、触发可选 fetch、`updateResult` 再算一次并通知；订阅回调里的 `observer.updateResult()`（`useBaseQuery.ts:120`）也会补算；
5. 后续重渲染时 `cache.get(hashB)` 已能拿到 B，若混合结果仍 `isError && !isFetching` 且 `throwOnError` 为真，`getHasError` 放行，`throw result.error`（`useBaseQuery.ts:145`）——抛出的可能仍是 A 代次的 selector 错误。

---

## 4. 当前契约：哪些状态组合是被代码与测试固定的

以下组合是**当前实现的既有契约**（JSDoc + 回归测试），任何修正都必须保留或显式演进：

| # | 组合 | 当前行为 | 依据 |
|---|---|---|---|
| C1 | Query 请求在重试后失败、无数据 | `status:'error'`、`error`=请求错误、`data:undefined`、`isLoadingError:true`；计数来自 Query | `query.ts:1005-1020`；`types.ts:1027-1029,1186-1197` |
| C2 | 已有数据的后台 refetch 请求失败 | 保留 `query.state.data`（原始数据），`status:'error'`、`isRefetchError:true`、`failureCount` 累加 | `query.ts:1005-1020`；`types.ts:1045-1047,1235-1246` |
| C3 | `select` 抛错（任意时点） | 结果 `isError:true`、`status:'error'`、`error`=select 异常；`error` 字段契约明确包含 select 抛出 | `types.ts:1000,1075`；React 测试 `useQuery.test.tsx:705-732` |
| C4 | **同一 query** 曾成功 select、之后 select 抛错 | `data` 保留上一次 `#selectResult`，`isRefetchError` 视 data 非空为 true | `queryObserver.test.tsx:600-650`；`types.ts:1235-1246` |
| C5 | 稳定 select + 输入引用未变 | 记忆命中，不重复执行；抛错的稳定 select 在重渲染时也不重跑，结果引用稳定 | `queryObserver.test.tsx:521-539,454-519`；React `734-772` |
| C6 | select 非引用稳定 / 输入变化 | 重新执行 select；持续抛错时每次相关更新都重跑 | `queryObserver.test.tsx:541-579,378-453` |
| C7 | placeholder 数据经过 select；select 在占位上抛错 | `isError:true`、`isPlaceholderData:false`、`data:undefined` | `queryObserver.test.tsx:581-598`；React `4346,4388` |
| C8 | 切到**无数据且无占位**的不同 query | 旧 select 错误清除，结果 `pending/error:null` | `queryObserver.test.tsx:652-685`；清空逻辑 `700-705` |
| C9 | `resetQueries` 使数据消失 | select 错误清除，回到 pending | `queryObserver.test.tsx:738-771` |
| C10 | 切走再切回同一 key（缓存数据仍在） | 清空后重新执行 select；若仍抛错则再次报错 | `queryObserver.test.tsx:32-53` |
| C11 | 记忆化占位（`prevResult.isPlaceholderData` 且 placeholder 选项同引用） | 复用 `prevResult.data`（已 selected），`skipSelect` | `queryObserver.ts:649-656`；测试 `687-736` 末段 |
| C12 | `keepPreviousData` / 函数式 placeholder 在 key 切换间保留上一查询原始数据并经 select 派生 | 切换帧 `success + isPlaceholderData:true + 旧 selected 数据`，新数据到达后转 `isPlaceholderData:false` | React `useQuery.test.tsx:1284-1347,1349-1397,1399-1463`；`7161`；文档 `docs/framework/react/guides/placeholder-query-data.md`、`paginated-queries.md` |
| C13 | 默认 `throwOnError` | 普通 `useQuery` 不抛错误边界，错误经 `result.error` 由页面处理；`suspense` 默认开启抛出 | `queryClient.ts:1119-1120`；`errorBoundaryUtils.ts:100-101` |

---

## 5. 会让调用方误判请求失败的状态组合（缺陷面）

以下组合**不在 §4 的契约保护内**（或与既有契约冲突），且都能在当前代码上复现：

- **M1｜旧 selector 错误附着到新 key 的 pending+placeholder 结果（R1-B0 / R2-B0 / R4-B0）**
  结果属于 B，`error` 却是 A 代次的 selector 异常（R2 中连 `errorUpdatedAt` 都沿用 A）。页面按 `result.error` 渲染错误时，会把一次数据转换失败表述为 B 的请求失败；R1/R4 中 `isLoadingError:true` 且 `isFetching:true` 同时成立——调用方常见的 `if (isLoadingError) return <ErrorPage/>` 会在 B 请求飞行期间展示 A 的错误页。

- **M2｜跨查询复用 `#selectResult` 作为错误态 data（R2-B0 / R3-B）**
  `error` 与 `data` 分属不同 query / 不同派生代次，但 `isRefetchError:true`、`hasData:true`。调用方据此进入“后台刷新失败、保留旧数据”分支（典型的错误条 + 旧表格 UI），而实测 `failureCount:0`、`failureReason:null` 证明**没有任何 queryFn 请求失败**。依赖 `failureReason` 做监控/告警/重试决策的代码会被误导。

- **M3｜placeholder 来源在 select 失败后被抹除（`queryObserver.ts:713`）**
  “对占位/上一查询数据的转换失败”与“当前查询首次请求失败”在结果上同形（C7 契约本身如此），调用方没有任何字段能区分失败发生在派生层还是网络层；`isPlaceholderData` 反而被强制为 false，连“当前展示的是占位”这一事实都丢失。

- **M4｜错误时间戳跨代沿用（`710-711`）**
  仅以错误实例相同为条件沿用 `errorUpdatedAt`；稳定 select 抛同一个错误对象、或探针/真实代码中复用错误实例时，B 结果携带 A 的失败时间，错误日志、Toast、排序都会错位。

- **M5｜错误边界被跨代错误触发（静态追踪，RP2 设计未实跑）**
  当 B 为 `enabled:false` 或请求已 idle、`throwOnError:true` 时，`getHasError` 只看合并后的 `result.isError/result.isFetching/result.error`，可能把 A 的 selector 错误抛到 B 切换后的边界渲染；边界 reset 状态与 `ensurePreventErrorBoundaryRetry` 对 `retryOnMount` 的改写（`errorBoundaryUtils.ts:47-52`）会进一步影响 B 的挂载重试。对 `throwOnError` 函数，两处分别喂入 `query.state.error`（可能为 null）与 `result.error`（selector 错误），行为更难预测。

- **M6｜浅比较/引用稳定使混合结果“固化”**
  `updateResult` 在 `shallowEqualObjects` 为真时不替换 `#currentResult`（`777-779`），`getOptimisticResult` 也只在浅不等时移动结果游标（`294-313`）。跨代混合若恰好字段引用稳定（如同一错误实例、同一 `#selectResult` 对象），配合 `notifyOnChangeProps`/tracked props 的选择性通知（`788-816`），部分只读取特定属性的组件可能收不到“归属已变”的通知，停留在旧组合画面。

- **已能自我收敛的对照路径**：切到无占位的空查询时 C8 清空生效；B 的真实请求失败后 Query 层在 B 上建立网络错误，且 placeholder 段要求 `status==='pending'`（`644`），B 进入 `error` 后占位不再触发、`data===undefined` 清空 select 槽，归属重新收敛到网络错误；B 成功且 select 成功时 `#selectError=null`（`695`），如 R1-B1 自愈。**缺陷集中在“新代次有 defined 数据（占位或缓存）但 select 槽未按代次重置”的缝隙里。**

调用方无法在应用层自行区分：`QueryObserverResult` 不暴露 `queryHash`、不区分错误来源（fetch vs select）、不标注错误所属代次；`error` 字段被契约复用于两类错误（`types.ts:1075`）。这正是需要在观察者所有权模型内修正的原因。

---

## 6. 根因归纳

1. **所有权与生命周期不匹配**：selector 错误/记忆是 observer 级单例，而它描述的派生输入随 `queryKey` 切换属于不同 `Query` 代次；`#updateQuery`（`837-854`）切换 Query 时不移交/重置 select 状态。
2. **合并顺序中的无条件覆盖**：`createResult` 先算网络状态与占位投影，最后用不查归属的 `#selectError` 覆盖 `error/status/isPlaceholderData`、用跨代 `#selectResult` 回填 `data`（`707-714`）。
3. **防护判据错误地使用“数据是否 undefined”而非“代次是否一致”**：`700-705` 的清空在占位/缓存提供 defined data 时被绕过；而覆盖段位于清空逻辑之后，不受其约束。
4. **标志与计数取自不同层**：`isLoadingError/isRefetchError` 由覆盖后的 status/data 反推，`failureCount/failureReason` 取自当前 Query，导致结果内部语义撕裂。
5. **渲染期与 effect 期双入口共享可变槽位**：`getOptimisticResult` 在渲染中以“新 query + 旧槽位”计算并发布快照，放大了跨代窗口。

---

## 7. 修正方向

### 方向 A（推荐）：把 select 派生状态按查询代次键控，覆盖合并只在同代次生效

在 `QueryObserver` 内为 select 槽增加归属标识，例如：

```ts
#selectGeneration?: {
  query: Query<TQueryFnData, TError, TQueryData, TQueryKey>
  queryHash: string
  input: unknown          // 最近一次成功/尝试的输入引用
  select: (...args: any[]) => unknown
}
// 错误与成功产物仍可保留单槽，但必须与 generation 绑定：
#selectError?: TError | null      // 仅当 #selectErrorGeneration === 当前代次时可用于覆盖
#selectResult?: TData
```

`createResult` 中**一律以入参 `query`（而不是 `this.#currentQuery`）确定本次代次**（这样渲染期 `getOptimisticResult` 与 effect 期 `setOptions→updateResult` 判定一致）：

1. 若 `query !== this.#selectGeneration?.query`（或 `query.queryHash` 不同），视为新派生代次：
   - 旧 `#selectError` **不得**参与 `707-714` 覆盖；旧 `#selectResult` **不得**作为新结果的 `data` 回填；
   - 记忆命中条件（`686`）增加 `this.#selectGeneration?.query === query`，跨 query 不命中旧记忆，对本次输入（可能是 `keepPreviousData` 重放的 A 原始数据）正常执行 select；
   - 新代次 select 成功 → 写新槽、`#selectError=null`；失败 → 记录**带当前 query 归属**的错误。
2. 同 query 内保留 C4 契约：覆盖段仅在错误属于当前 `query` 时生效，`data` 取**同代次**最后成功的 `#selectResult`；该 query 首次 select 即失败时 `data=undefined`。
3. `errorUpdatedAt` 沿用条件增加“同代次”约束（保留 C5 的结果引用稳定与测试 `521-539`）；跨代次使用 `Date.now()`。
4. placeholder 路径无需特殊豁免：它产出的 `data` 只是当前代次的 select 输入；“函数式占位返回上一查询原始数据”时，select 是在为 **B 的占位投影**做转换，其成功/失败都记入 B 代次——这与 C12（占位经过 select）一致，且不再把 A 的成功派生值冒充 B 的数据。
5. （可选，语义更完整）在公开结果上增加错误来源标记，如 `errorSource: 'query' | 'select'`，并让 `isLoadingError/isRefetchError` 与该来源协调；这属于公开类型变更，需要 changeset、`queryObserver.test-d.tsx`/React 类型测试与全部适配器确认。**若不做字段扩展，至少应在 JSDoc 中明确 `failureCount/failureReason` 只反映 `queryFn` 请求，并保证不出现跨代 data/error 组合。**

这是最小且正确的核心层修正：缺陷在所有适配器共享的投影里，适配器局部无法访问私有槽位；无新依赖；每次结果仅增加一次身份比较与少量赋值；改动完全位于已打包的 `query-core` `QueryObserver` 内，不影响 tree-shaking。

### 方向 B（更小的局部收紧，可作为第一步 PR）：给现有单槽加 query 归属闸门

不引入代次对象，只做两处：

- 新增 `#selectErrorQuery?: Query`（或直接存 `queryHash`），在 select 成功清空时一并重置、catch 时记录为当前 `query`；同时给 `#selectResult` 记一个归属 query。
- 覆盖段改为 `if (this.#selectError && this.#selectErrorQuery === query)`；记忆命中条件加 `&& this.#selectResultQuery === query`；把 `700-705` 的清空逻辑重构为“代次不一致即丢弃旧错误/旧结果”，使 placeholder/缓存 defined-data 路径同样受保护。

代价：单槽无法为“同一 observer 在两个都有 select 错误的 query 间来回切换”保留各自的陈旧派生（当前架构下 `QueriesObserver` 为每个 query 建独立 child observer，`useQueries` 不受影响；单 observer 场景本就只有一个 `#currentResult`）。改动面最小、最易回滚，适合先以回归测试驱动落地；方向 A 是其完整形态。

### 方向 C（调用方缓解，不能替代核心修复）

- 让 `select` 成为**全函数**：内部 try/catch，转换失败时返回约定的 fallback 或 `undefined`（把转换失败建模为数据而非 observer 错误通道）；
- 或在页面层对 `queryKey` 维度用 `key` 重挂查询组件 / 为每个 key 使用独立 observer，避免 observer 跨 key 复用（代价是失去 `keepPreviousData` 连续性与 select 记忆）；
- 核心修复落地前，请求级错误判断应回到缓存事实：`queryClient.getQueryState(key)?.error`（网络错误），不要仅凭合并后的 `result.isRefetchError/failureReason` 推断请求失败。

---

## 8. 对记忆化与已有页面行为的影响

**对记忆化（正面、可控）**

- C5 的同 query 记忆命中（输入引用 + select 引用均不变则跳过执行、结果引用稳定）完全保留；结构共享导致未变数据引用稳定（`replaceEqualDeep`）的行为不变。
- 变化仅在于：记忆槽增加 query 归属后，**跨 query 的“命中”不再返回别代次的 `#selectResult`**（R2 证明这种命中产出的正是错误组合），切换 key 时会对新代次输入重跑一次 select。对纯函数 transform 成本可忽略；对昂贵 select，可在方向 A 中把单槽升级为 `queryHash → slot` 的小缓存，保留“切回旧 key”的记忆——但必须与 C10 协调：测试 `queryObserver.test.tsx:32-53` 要求切回仍抛错的 key 时重新得到错误，因此缓存应同时记忆“失败”并与该 query 绑定（C5/测试 `734-772` 本就允许稳定抛错 select 被记忆为失败）。
- 失败后 `#selectInput`（失败输入）与 `#selectResult`（旧成功输出）脱节的问题应在重构中理顺：建议把“最后成功记忆对”与“最近错误（含归属/时间）”分成两个槽，避免失败输入污染下一次记忆判定。

**对已有页面行为（一处可观察变化，需 changeset 说明）**

- 同 query 的“转换失败保留旧 selected 数据”（C4，分页/列表刷新中常见的“旧数据 + 错误提示”）**行为不变**，因为归属键正是用来区分“同 query 跨 refetch”与“跨 query 切换”。
- `keepPreviousData` + select 的主流分页/ lagged 查询页面（C12，React 测试 `1284-1463` 及 docs 的 paginated-queries / placeholder-query-data 指南）在**成功路径上零变化**：占位 select 成功仍得到 `success + isPlaceholderData:true + 上一查询的选中值`。
- 变化发生在**跨 key 且占位/缓存数据的 select 失败**时：页面不再可能在 B 的错误结果里看到 A 的 selected 数据；`data` 要么是 B 代次占位输入的派生结果、要么为 `undefined`，错误严格属于当前投影。这是报告所要求的修正，但对个别“意外依赖跨代 stale `#selectResult` 渲染”的页面是行为变化，应在 changeset 与 PR 描述中明确（按语义属 bugfix，建议 patch 发布并在 changelog 写明）。
- 错误边界场景（M5）修复后：切换 key 不会把上一 key 的 selector 错误抛进新 key 的边界；`QueryErrorResetBoundary` 的 reset 与 `retryOnMount` 联动变得可预测。`throwOnError` 函数两处输入不一致（§2.3）建议作为单独议题评估，不在本次归属修复中捆绑。
- 多适配器：React 与 Preact 的 `useBaseQuery` 同构，核心修复同时生效；需补 React/Preact 组件级回归；Solid/Vue/Svelte/Angular 跑各自现有套件确认。`useQueries`（`QueriesObserver`，`queriesObserver.ts:253-285` 为每个 match 调 child `getOptimisticResult`）每个 query 有独立 child observer，天然不受单槽跨 query 污染，但应补一个 `useQueries` + 多个 select 抛错的组合测试确认 `combine` 聚合不引入新的跨结果假设。
- DevTools 与文档：selector 错误仍不进 QueryCache/DevTools query 错误；若后续要在 DevTools 展示派生错误，可订阅已有的 `observerResultsUpdated` 通知（`queryObserver.ts:830-833`），属于独立特性。JSDoc（`types.ts` 中 `error`/`status`/`isLoadingError`/`isRefetchError`/`select` 的说明）应随修复更新，明确“select 错误是观察者派生错误、与 Query 网络错误同通道但归属不同代次”。
- 包体积/成本：无新依赖、无新模块；每结果 O(1) 身份比较；不影响 tree-shaking 与按需打包。按仓库 `AGENTS.md` 要求，实际 PR 还需报告 Preview CI 的 Size limit 各条目字节/百分比变化与压缩模式——本诊断环境无法获取该 CI 数据，标记为待补。

---

## 9. 建议的回归测试（先在当前 HEAD 上失败、修复后通过）

核心层（`packages/query-core/src/__tests__/queryObserver.test.tsx`，沿用 fake timers / `sleep` / `createKey` 风格）：

1. **T1（R1 回归）**：A 的数据使稳定 select 抛错；`setOptions` 切到 pending B 并带 `placeholderData: (prev) => prev`（或静态占位）与同一 select；断言切换后同步结果的错误归属新代次（不得复用 A 的错误实例/时间戳），且 `data` 不是 A 的 `#selectResult`；推进 B 成功且 select 成功后恢复 `success`。该测试在当前代码上应观察到 `R1-B0` 式混合快照。
2. **T2（R2 回归 + C4 保护）**：A 先成功、再以坏 refetch 触发 select 抛错，断言 A2 仍 `error + 旧 selected data`（保留 `600-650` 契约）；随后切 B + 函数式占位，断言 B 结果不回填 A 的第一次 selected 值、`errorUpdatedAt` 为新代次。
3. **T3（R3 回归）**：A select 失败且存在旧成功派生；切到自带坏缓存数据的 B 且 B select 抛错；断言 B 结果 `data` 为 `undefined` 或 B 代次产物，绝不等于 A 的 selected 值。
4. **T4（补强现有 `687-736`）**：在 B 抛错的中间帧断言 `error` 与 `data` 的归属（现有用例只断言 `status:'error'`，未检查 data/error 串代），再验证 C 的占位成功帧。
5. **T5（记忆化保护）**：同一 query 稳定 select 重渲染执行次数不变（保护 C5）；跨 query 切换后对新输入重新执行（计数 +1），切回旧 key 时按 C10 重新得到错误。
6. **T6（reset/切换收敛）**：现有 `652/738` 之外，增加“带 placeholder 的失败代次 → reset 当前 query → 占位/错误清除”的组合。

适配器层：

7. **T7（React 组件级，对应报告页面）**：`Page` 用按钮切换 id；A 坏 select、默认 `throwOnError:false`，页面同时渲染 `state.error?.message` 与 `JSON.stringify(state.data)`；切到慢请求 B + `keepPreviousData`；断言切换后 DOM 中错误文案与数据组合只对应 B 代次（当前实现会渲染 A 错误 + 跨代 data/占位被抹除）。
8. **T8（错误边界）**：`throwOnError:true` + 新 key `enabled:false`（或 idle）+ `ErrorBoundary`；断言边界收到的错误是 B 代次错误而非 A 的同一实例（即我在 React 探针 RP2 中设计、但本环境未能执行的序列）。
9. **T9（Preact 同构）**：在 `packages/preact-query/src/__tests__` 移植 T7 的精简版，确认适配器层无额外分歧。
10. 若引入 `errorSource` 等公开类型字段：在 `queryObserver.test-d.tsx` 与 react-query 类型测试中覆盖公共类型行为；运行 `pnpm nx run @tanstack/query-core:test:types` 及各包 `test:types`。

建议验证命令（从仓库根目录，按 `CONTRIBUTING.md` 不用包内 `pnpm test:lib`）：

```bash
pnpm nx run @tanstack/query-core:test:lib
pnpm nx run @tanstack/react-query:test:lib
pnpm nx run @tanstack/preact-query:test:lib
```

并按贡献指南补 changeset、更新 JSDoc/相关指南页与 PR 模板要求的 Size limit 数据。

---

## 10. 本次诊断的验证记录与明确的未验证项

**已验证（当前代码、当前环境实跑）**

- 完整阅读并交叉核对：`queryObserver.ts`（973 行全文）、`query.ts` 状态机相关段落、`utils.ts` 的 `replaceData/shouldThrowError`、`types.ts` 结果契约 JSDoc、`queriesObserver.ts` 聚合路径、React `useBaseQuery.ts` 与 `errorBoundaryUtils.ts`、Preact `useBaseQuery.ts` 对应段；
- 阅读了全部相关既有测试：`queryObserver.test.tsx` 中 selector/错误/泄漏/占位/reset 用例（32-53、521-771 等）与 React `useQuery.test.tsx` 中 selector 抛错、稳定 select、placeholder+select、keepPreviousData 用例（705-772、1284-1463、4346-4450、7161 附近）；
- 临时探针 R1–R4（核心 `QueryObserver`，fake timers）实跑 **4/4 通过**，关键快照已引用在 §1.2；探针文件已删除，`git status` 干净（仅新增本文件）；
- 基线测试：`@tanstack/query-core` 全量 **22 个测试文件 / 670 个测试全部通过**；`queryObserver.test.tsx` 单文件 **79/79**；`-t "select"` 过滤 **22/22** 且类型检查无错误。

**未验证 / 受限（不夸大为已验证）**

- React/Preact 组件级探针**未能运行**：该快照工作区只链接了 query-core 的测试工具链，`packages/react-query` 没有 `node_modules`，根 `node_modules/.pnpm` 中没有 `react`、`react-dom`、`@vitejs/plugin-react`，react-query 的 `vite.config.ts` 因无法解析 `@vitejs/plugin-react` 而加载失败。因此 §3.5 的 React 渲染时序、§5-M5 的错误边界抛错、§9-T7/T8 属于**基于逐行静态追踪 + 核心实测的推断**，尚未在适配器运行时复现；建议在完整 `pnpm install` 的环境中用 T7/T8 补证。
- 未修改任何生产代码或既有测试，未提交 commit，未创建 PR（本任务交付物为诊断文档）。
- 未获取上游仓库最新 issue/PR 状态与 Preview CI Size 数据；网络搜索未返回与本残留路径直接对应的上游修复。本文结论全部来自该检出的实际代码与本地复现。
