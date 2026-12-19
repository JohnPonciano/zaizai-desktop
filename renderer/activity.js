const desk = window.zaiDesk
const textEl = document.getElementById('text')

document.getElementById('stop').addEventListener('click', () => {
  if (desk) void desk.stopActiveBot()
})

if (desk && desk.onActivity) {
  desk.onActivity(payload => {
    const names = (payload && payload.names) || []
    if (!names.length) return
    textEl.textContent = names.length === 1
      ? `${names[0]} está usando este computador`
      : `${names[0]} e mais ${names.length - 1} estão usando este computador`
  })
}
