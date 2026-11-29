<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { ArrowDownTrayIcon, BugAntIcon, ClipboardDocumentIcon, TrashIcon, XMarkIcon } from '@heroicons/vue/24/outline';
import type { PlaybackDiagnostics } from '../video/playbackDiagnostics';
import { useToastsStore } from '@/stores/toasts.store';
import AppIcon from '@/ui/base/AppIcon.vue';
import BaseButton from '@/ui/base/BaseButton.vue';
import BaseCard from '@/ui/base/BaseCard.vue';
import BaseDialog from '@/ui/base/BaseDialog.vue';
import BaseIconButton from '@/ui/base/BaseIconButton.vue';

const props = defineProps<{ diagnostics: PlaybackDiagnostics; readMetrics: () => Record<string, unknown> }>();
const { t } = useI18n(), toasts = useToastsStore();
const open = ref(false), reportText = ref(''), textarea = ref<HTMLTextAreaElement | null>(null);
const downloads = new Map<string, number>();
function snapshot() {
  props.diagnostics.record('snapshot', {}, props.readMetrics());
  reportText.value = props.diagnostics.exportText({ userAgent: navigator.userAgent, language: navigator.language,
    mediaSource: typeof MediaSource !== 'undefined', managedMediaSource: 'ManagedMediaSource' in globalThis });
}
function openLogs() { snapshot(); open.value = true; }
function clearLogs() { props.diagnostics.clear(); snapshot(); }
async function copyLogs() {
  try {
    if (!navigator.clipboard?.writeText) throw Error('Clipboard unavailable');
    await navigator.clipboard.writeText(reportText.value);
    toasts.push({ message: t('playbackDiagnostics.copied'), tone: 'success' });
  } catch {
    textarea.value?.focus(); textarea.value?.select();
    textarea.value?.setSelectionRange(0, reportText.value.length);
    toasts.push({ message: t('playbackDiagnostics.copyManually'), tone: 'warning' });
  }
}
function downloadLogs() {
  let url: string | undefined;
  try {
    url = URL.createObjectURL(new Blob([reportText.value], { type: 'application/json;charset=utf-8' }));
    const downloadUrl = url;
    const link = document.createElement('a');
    link.href = url; link.download = `icinema-playback-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    document.body.appendChild(link); link.click(); link.remove();
    downloads.set(downloadUrl, window.setTimeout(() => { URL.revokeObjectURL(downloadUrl); downloads.delete(downloadUrl); }, 30_000));
  } catch {
    if (url) URL.revokeObjectURL(url);
    toasts.push({ message: t('playbackDiagnostics.downloadFailed'), tone: 'danger' });
  }
}
onBeforeUnmount(() => { for (const [url, timer] of downloads) { window.clearTimeout(timer); URL.revokeObjectURL(url); } });
</script>

<template>
  <BaseButton class="diagnosticsTrigger" @click="openLogs"><AppIcon :icon="BugAntIcon" :size="17" />{{ t('playbackDiagnostics.title') }}</BaseButton>
  <BaseDialog v-model="open" :max-width="760" :aria-label="t('playbackDiagnostics.title')">
    <BaseCard class="diagnosticsDialog">
      <header><h2>{{ t('playbackDiagnostics.title') }}</h2>
        <BaseIconButton :aria-label="t('common.close')" :title="t('common.close')" @click="open = false"><AppIcon :icon="XMarkIcon" :size="20" /></BaseIconButton>
      </header>
      <textarea ref="textarea" :value="reportText" readonly spellcheck="false" :aria-label="t('playbackDiagnostics.contents')" />
      <footer>
        <BaseIconButton :aria-label="t('playbackDiagnostics.clear')" :title="t('playbackDiagnostics.clear')" @click="clearLogs"><AppIcon :icon="TrashIcon" :size="18" /></BaseIconButton>
        <div class="actions">
          <BaseButton @click="downloadLogs"><AppIcon :icon="ArrowDownTrayIcon" :size="18" />{{ t('playbackDiagnostics.download') }}</BaseButton>
          <BaseButton variant="primary" @click="copyLogs"><AppIcon :icon="ClipboardDocumentIcon" :size="18" />{{ t('playbackDiagnostics.copy') }}</BaseButton>
        </div>
      </footer>
    </BaseCard>
  </BaseDialog>
</template>

<style scoped>
.diagnosticsTrigger { position: absolute; top: 10px; left: 10px; z-index: 10; height: 32px; min-height: 32px; padding: 0 10px; font-size: 12px; }
.diagnosticsTrigger :deep(.content), .actions :deep(.content) { display: inline-flex; align-items: center; gap: 6px; }
.diagnosticsDialog { display: grid; gap: 12px; min-width: 0; max-height: calc(100dvh - 48px); }
header, footer, .actions { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
h2 { margin: 0; font-size: 18px; }
textarea { box-sizing: border-box; width: 100%; min-width: 0; height: min(45dvh, 400px); min-height: 100px; resize: none; border: 1px solid var(--c-border); border-radius: var(--r-2); padding: 10px; color: var(--c-text); background: var(--c-bg); font: 12px/1.5 monospace; white-space: pre; overflow: auto; -webkit-user-select: text; user-select: text; }
@media (max-width: 480px) { .diagnosticsDialog { padding: 12px; } .actions { gap: 6px; } .actions :deep(.btn) { padding: 0 10px; } }
</style>
