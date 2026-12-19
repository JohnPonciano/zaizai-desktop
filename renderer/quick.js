const desk = window.zaiDesk
const input = document.getElementById('text')
const sendButton = document.getElementById('send')
const errorEl = document.getElementById('error')

window.addEventListener('focus', () => input.focus())

let sending = false

async function send() {
  const text = input.value.trim()
  if (!text || !desk || sending) return
  sending = true
  sendButton.disabled = true
  errorEl.textContent = ''
  try {
    const result = await desk.quickSend(text)
    if (result && result.ok) {
      input.value = ''
    } else {
      errorEl.textContent = (result && result.error) || 'Não consegui enviar.'
    }
  } catch (error) {
    errorEl.textContent = String(error && error.message ? error.message : error)
  } finally {
    sending = false
    sendButton.disabled = false
    input.focus()
  }
}

sendButton.addEventListener('click', () => { void send() })
input.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    void send()
  } else if (event.key === 'Escape') {
    if (desk) void desk.quickClose()
  }
})
