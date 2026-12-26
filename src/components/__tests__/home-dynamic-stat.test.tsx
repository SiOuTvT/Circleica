import { renderHook, act } from "@testing-library/react"
import { useStatRotation } from "@/components/home-dynamic-stat"

const items = [
  { key: "a", label: "本周新增", value: 3 },
  { key: "b", label: "资源总数", value: 120 },
  { key: "c", label: "今日签到", value: 57 },
  { key: "d", label: "本周新用户", value: 8 },
  { key: "e", label: "本周评论", value: 42 },
] as const

describe("useStatRotation", () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  it("renders stable index 0 before any tick", () => {
    const { result } = renderHook(() => useStatRotation(items.length))
    expect(result.current.index).toBe(0)
  })

  it("advances one slot per interval and wraps around at the end", () => {
    const { result } = renderHook(() => useStatRotation(items.length, { intervalMs: 4000 }))
    act(() => jest.advanceTimersByTime(4000))
    expect(result.current.index).toBe(1)
    act(() => jest.advanceTimersByTime(4000))
    expect(result.current.index).toBe(2)
    // 末档回绕到首档
    act(() => {
      jest.advanceTimersByTime(4000 * 3)
    })
    expect(result.current.index).toBe(0)
  })

  it("pauses rotation while paused (hover/focus)", () => {
    const { result } = renderHook(() => useStatRotation(items.length, { intervalMs: 4000, paused: true }))
    act(() => jest.advanceTimersByTime(12000))
    expect(result.current.index).toBe(0)
  })

  it("resumes from the current slot once pause is released", () => {
    const { result, rerender } = renderHook(
      ({ paused }: { paused: boolean }) => useStatRotation(items.length, { intervalMs: 4000, paused }),
      { initialProps: { paused: true } },
    )
    act(() => jest.advanceTimersByTime(12000))
    rerender({ paused: false })
    act(() => jest.advanceTimersByTime(4000))
    expect(result.current.index).toBe(1)
  })

  it("never auto-rotates under prefers-reduced-motion", () => {
    const { result } = renderHook(() => useStatRotation(items.length, { intervalMs: 4000, reducedMotion: true }))
    act(() => jest.advanceTimersByTime(20000))
    expect(result.current.index).toBe(0)
  })

  it("single item: no rotation and no dots-driven movement", () => {
    const { result } = renderHook(() => useStatRotation(1, { intervalMs: 4000 }))
    act(() => jest.advanceTimersByTime(12000))
    expect(result.current.index).toBe(0)
  })

  it("empty list: goTo is a no-op and index stays 0", () => {
    const { result } = renderHook(() => useStatRotation(0))
    act(() => result.current.goTo(2))
    expect(result.current.index).toBe(0)
  })

  it("goTo jumps to an absolute slot and normalizes out-of-range values", () => {
    const { result } = renderHook(() => useStatRotation(items.length, { intervalMs: 4000 }))
    act(() => result.current.goTo(3))
    expect(result.current.index).toBe(3)
    act(() => result.current.goTo(7)) // 7 % 5 = 2
    expect(result.current.index).toBe(2)
    act(() => result.current.goTo(-1)) // (-1 % 5 + 5) % 5 = 4
    expect(result.current.index).toBe(4)
  })

  it("clears the interval on unmount (no setState after unmount)", () => {
    const { result, unmount } = renderHook(() => useStatRotation(items.length, { intervalMs: 4000 }))
    unmount()
    expect(() => act(() => jest.advanceTimersByTime(40000))).not.toThrow()
    expect(result.current.index).toBe(0)
  })
})
