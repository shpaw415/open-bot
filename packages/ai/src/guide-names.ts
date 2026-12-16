// Stable guide IDs also identify saved choices and recording directories.
const names = {
  Laya: { female: "Laya", male: "Liam" },
  Ero: { female: "Elena", male: "Ero" },
  Yuri: { female: "Yuna", male: "Yuri" },
  Donny: { female: "Dani", male: "Donny" },
}

export function guideName(guide: unknown, variant: unknown) {
  const id = guide === "Ero" || guide === "Yuri" || guide === "Donny" ? guide : "Laya"
  return names[id][variant === "male" ? "male" : "female"]
}
