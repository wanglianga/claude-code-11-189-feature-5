import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { AuditionEngine } from './audio/engine'
import { HandoverConsole } from './audio/handover'
import type { HandoverManifest } from './audio/handover-types'
import type { Manifest, VersionId } from './audio/types'
import './style.css'

async function bootstrap() {
  // 入口先呈现稿件：manifest 体积小且不加网络成型，保证“先读稿”不被音频延迟影响
  const [manifest, handoverManifest] = await Promise.all([
    fetch('./samples/manifest.json', { cache: 'no-store' }).then((r) => r.json()) as Promise<Manifest>,
    fetch('./samples/handover.json', { cache: 'no-store' }).then((r) => r.json()) as Promise<HandoverManifest>,
  ])
  const engine = new AuditionEngine(manifest)
  const handover = new HandoverConsole(handoverManifest)
  // 自动化校听与控制台复核入口
  ;(window as unknown as { __audition: AuditionEngine }).__audition = engine
  ;(window as unknown as { __handover: HandoverConsole }).__handover = handover

  const root = createRoot(document.getElementById('root')!)
  root.render(
    <StrictMode>
      <App engine={engine} manifest={manifest} handover={handover} />
    </StrictMode>,
  )

  // 事件绑定在 React 之外做一次：读稿门控由复选框受控状态保证；停止/签认始终可达。
  // 全局「停止」同时停止两版校听与交班名册/成品复听，但不影响正在进行的批次制作。
  document.addEventListener('click', (event) => {
    const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-testid]')
    if (!btn || btn.disabled) return
    const testid = btn.dataset.testid
    if (testid === 'play-R1') void engine.play('R1' as VersionId)
    else if (testid === 'play-R2') void engine.play('R2' as VersionId)
    else if (testid === 'stop') {
      engine.stop()
      handover.stopPlayback()
    } else if (testid === 'sign') engine.sign()
  })
}

void bootstrap()
