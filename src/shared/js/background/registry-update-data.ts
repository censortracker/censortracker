// Registry update periods in minutes; 0 disables scheduled updates.
export const registryUpdateIntervals = [0, 30, 60, 180, 360, 720, 1440]
export const defaultRegistryUpdateInterval = 60

export const validRegistryUpdateInterval = (value: unknown): value is number =>
  typeof value === 'number' && registryUpdateIntervals.includes(value)

// With updates disabled, the registry is still refreshed once in two weeks.
// A daily alarm checks the age, because Firefox drops alarms on restart.
export const shadowRegistryUpdateMinutes = 20160
export const shadowRegistryCheckMinutes = 1440

// A missing check time or one from the future counts as outdated.
export const registryRefreshDue = (
  interval: unknown, checkedAt: unknown, now: number,
) => interval !== 0 || typeof checkedAt !== 'number' ||
  !Number.isFinite(checkedAt) || checkedAt <= 0 || checkedAt > now ||
  now - checkedAt >= shadowRegistryUpdateMinutes * 60000
