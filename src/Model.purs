module Model (simulate) where

import Prelude

import Data.Array as Array
import Data.Foldable (foldl, sum)
import Data.Maybe (fromMaybe)

type Scenario =
  { strategy :: Int
  , servers :: Int
  , arrivalsPerTick :: Int
  , normalServicePerTick :: Int
  , slowServerCount :: Int
  , slowServicePerTick :: Int
  , ticks :: Int
  , observationIntervalTicks :: Int
  , telemetryCoveragePercent :: Int
  , seed :: Int
  }

type TimelinePoint =
  { tick :: Int
  , actualQueue :: Int
  , observedQueue :: Int
  , hiddenQueue :: Int
  , peakBackendQueue :: Int
  , completedThisTick :: Int
  }

type SimulationState =
  { queues :: Array Int
  , assignments :: Array Int
  , completed :: Int
  , peakQueues :: Array Int
  , latencyEstimates :: Array Int
  , seed :: Int
  , snapshot :: Array Int
  , timeline :: Array TimelinePoint
  }

type Result =
  { strategy :: Int
  , servers :: Int
  , measuredServers :: Int
  , totalArrivals :: Int
  , completed :: Int
  , completionPercent :: Int
  , actualQueue :: Int
  , observedQueue :: Int
  , hiddenQueue :: Int
  , queueVisibilityPercent :: Int
  , slowBackendQueue :: Int
  , peakBackendQueue :: Int
  , overloadedServers :: Int
  , p50ProjectedWaitTicks :: Int
  , p99ProjectedWaitTicks :: Int
  , maxBackendSharePercent :: Int
  , assignmentSpread :: Int
  , assignments :: Array Int
  , finalQueues :: Array Int
  , timeline :: Array TimelinePoint
  }

bound :: Int -> Int -> Int -> Int
bound low high value = max low (min high value)

at :: Int -> Array Int -> Int
at index values = fromMaybe 0 (Array.index values index)

setAt :: Int -> Int -> Array Int -> Array Int
setAt index value values = fromMaybe values (Array.updateAt index value values)

incrementAt :: Int -> Int -> Array Int -> Array Int
incrementAt index amount values = setAt index (at index values + amount) values

nextSeed :: Int -> Int
nextSeed seed = (seed * 25173 + 13849) `mod` 65536

randomIndex :: Int -> Int -> Int
randomIndex seed count = (seed / 256) `mod` count

serverCapacity :: Scenario -> Int -> Int
serverCapacity scenario index =
  if index >= scenario.servers - scenario.slowServerCount then
    scenario.slowServicePerTick
  else
    scenario.normalServicePerTick

measuredServerCount :: Scenario -> Int
measuredServerCount scenario =
  bound 1 scenario.servers
    ((scenario.servers * scenario.telemetryCoveragePercent) / 100)

visibleQueue :: Scenario -> Array Int -> Int
visibleQueue scenario queues =
  let measured = measuredServerCount scenario
  in sum (Array.mapWithIndex (\index queue -> if index < measured then queue else 0) queues)

hiddenQueue :: Scenario -> Array Int -> Int
hiddenQueue scenario queues =
  let measured = measuredServerCount scenario
  in sum (Array.mapWithIndex (\index queue -> if index >= measured then queue else 0) queues)

metricAt :: Scenario -> SimulationState -> Int -> Int
metricAt scenario state index =
  if scenario.strategy == 2 then at index state.queues
  else at index state.snapshot

chooseBackend :: Scenario -> Int -> Int -> SimulationState -> Int
chooseBackend scenario tick ordinal state =
  let
    seedA = nextSeed state.seed
    seedB = nextSeed seedA
    first = randomIndex seedA scenario.servers
    rawSecond = randomIndex seedB scenario.servers
    second =
      if rawSecond == first then (rawSecond + 1) `mod` scenario.servers
      else rawSecond
    firstLoad = metricAt scenario state first
    secondLoad = metricAt scenario state second
  in
    if scenario.strategy == 1 then
      (tick * scenario.arrivalsPerTick + ordinal) `mod` scenario.servers
    else if scenario.strategy == 0 then first
    else if firstLoad <= secondLoad then first
    else second

assignOne :: Scenario -> Int -> SimulationState -> Int -> SimulationState
assignOne scenario tick state ordinal =
  let
    seedA = nextSeed state.seed
    seedB = nextSeed seedA
    selected = chooseBackend scenario tick ordinal state
    queueBefore = at selected state.queues
    queueAfter = queueBefore + 1
    capacity = serverCapacity scenario selected
    waitEstimate = 1 + queueBefore / max 1 capacity
  in
    state
      { queues = setAt selected queueAfter state.queues
      , assignments = incrementAt selected 1 state.assignments
      , peakQueues = setAt selected (max queueAfter (at selected state.peakQueues)) state.peakQueues
      , latencyEstimates = Array.snoc state.latencyEstimates waitEstimate
      , seed = seedB
      }

runTick :: Scenario -> SimulationState -> Int -> SimulationState
runTick scenario state tick =
  let
    drained = Array.mapWithIndex
      (\index queue -> min queue (serverCapacity scenario index))
      state.queues
    queuesAfterDrain = Array.zipWith (-) state.queues drained
    completedThisTick = sum drained
    measured = measuredServerCount scenario
    refreshedSnapshot =
      if tick `mod` scenario.observationIntervalTicks == 0 then
        Array.mapWithIndex
          (\index queue -> if index < measured then queue else 0)
          queuesAfterDrain
      else
        state.snapshot
    base =
      state
        { queues = queuesAfterDrain
        , completed = state.completed + completedThisTick
        , snapshot = refreshedSnapshot
        }
    assigned = foldl (assignOne scenario tick) base
      (Array.range 0 (scenario.arrivalsPerTick - 1))
    point =
      { tick
      , actualQueue: sum assigned.queues
      , observedQueue: sum assigned.snapshot
      , hiddenQueue: hiddenQueue scenario assigned.queues
      , peakBackendQueue: foldl max 0 assigned.queues
      , completedThisTick
      }
  in
    assigned { timeline = Array.snoc assigned.timeline point }

percentile :: Int -> Array Int -> Int
percentile percent values =
  let
    sorted = Array.sort values
    index = max 0 (((Array.length sorted - 1) * percent) / 100)
  in
    fromMaybe 0 (Array.index sorted index)

normalize :: Scenario -> Scenario
normalize scenario =
  let
    servers = bound 2 64 scenario.servers
    normalService = bound 1 50 scenario.normalServicePerTick
  in
    { strategy: bound 0 3 scenario.strategy
    , servers
    , arrivalsPerTick: bound 1 1000 scenario.arrivalsPerTick
    , normalServicePerTick: normalService
    , slowServerCount: bound 1 (servers - 1) scenario.slowServerCount
    , slowServicePerTick: bound 1 normalService scenario.slowServicePerTick
    , ticks: bound 20 1000 scenario.ticks
    , observationIntervalTicks: bound 1 100 scenario.observationIntervalTicks
    , telemetryCoveragePercent: bound 5 100 scenario.telemetryCoveragePercent
    , seed: bound 1 65535 scenario.seed
    }

simulate :: Scenario -> Result
simulate rawScenario =
  let
    scenario = normalize rawScenario
    zeroes = Array.replicate scenario.servers 0
    initial =
      { queues: zeroes
      , assignments: zeroes
      , completed: 0
      , peakQueues: zeroes
      , latencyEstimates: []
      , seed: scenario.seed
      , snapshot: zeroes
      , timeline: []
      }
    final = foldl (runTick scenario) initial (Array.range 0 (scenario.ticks - 1))
    totalArrivals = scenario.arrivalsPerTick * scenario.ticks
    actual = sum final.queues
    visible = visibleQueue scenario final.queues
    hidden = hiddenQueue scenario final.queues
    maxAssignments = foldl max 0 final.assignments
    minAssignments = foldl min maxAssignments final.assignments
    peak = foldl max 0 final.peakQueues
    slowQueue = sum (Array.mapWithIndex
      (\index queue ->
        if index >= scenario.servers - scenario.slowServerCount then queue else 0)
      final.queues)
    overloaded = sum (Array.mapWithIndex
      (\index queue ->
        if queue > serverCapacity scenario index * scenario.observationIntervalTicks then 1
        else 0)
      final.queues)
    observed =
      if scenario.strategy == 3 then sum final.snapshot
      else actual
    visibility =
      if scenario.strategy == 3 && actual > 0 then (visible * 100) / actual
      else 100
  in
    { strategy: scenario.strategy
    , servers: scenario.servers
    , measuredServers: measuredServerCount scenario
    , totalArrivals
    , completed: final.completed
    , completionPercent: (final.completed * 100) / max 1 totalArrivals
    , actualQueue: actual
    , observedQueue: observed
    , hiddenQueue: if scenario.strategy == 3 then hidden else 0
    , queueVisibilityPercent: visibility
    , slowBackendQueue: slowQueue
    , peakBackendQueue: peak
    , overloadedServers: overloaded
    , p50ProjectedWaitTicks: percentile 50 final.latencyEstimates
    , p99ProjectedWaitTicks: percentile 99 final.latencyEstimates
    , maxBackendSharePercent: (maxAssignments * 100) / max 1 totalArrivals
    , assignmentSpread: maxAssignments - minAssignments
    , assignments: final.assignments
    , finalQueues: final.queues
    , timeline: final.timeline
    }
