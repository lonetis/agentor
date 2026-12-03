<script setup lang="ts">
import { uploadWithProgress, UploadError } from '~/utils/xhr-upload';

const props = defineProps<{
  containerId: string;
  /** The worker's display label (shown in the description). */
  containerName: string;
}>();

const open = defineModel<boolean>('open', { default: false });

const { titleId, content: dialogContent } = useDialogLabel();

const files = ref<File[]>([]);
const isUploading = ref(false);
const uploadError = ref('');
const uploaded = ref(0);
const total = ref(0);
let abort: AbortController | null = null;

const percent = computed(() => (total.value > 0 ? Math.min(100, Math.round((uploaded.value / total.value) * 100)) : 0));
const totalSize = computed(() => files.value.reduce((sum, f) => sum + f.size, 0));

watch(open, (isOpen) => {
  if (!isOpen) {
    files.value = [];
    uploadError.value = '';
  }
});

function close() {
  if (isUploading.value) {
    abort?.abort();
    return;
  }
  open.value = false;
}

async function upload() {
  if (files.value.length === 0 || isUploading.value) return;

  isUploading.value = true;
  uploadError.value = '';
  uploaded.value = 0;
  total.value = totalSize.value;
  abort = new AbortController();
  try {
    const formData = new FormData();
    for (const file of files.value) {
      // The file name carries the path inside /workspace (folders keep theirs).
      formData.append('files', file, file.name);
    }
    await uploadWithProgress(`/api/containers/${props.containerId}/workspace`, {
      body: formData,
      signal: abort.signal,
      onProgress: ({ loaded, total: t }) => {
        uploaded.value = loaded;
        if (t) total.value = t;
      },
    });
    open.value = false;
  } catch (err) {
    // Keep the modal open and surface the failure rather than silently closing.
    uploadError.value = err instanceof UploadError && err.aborted
      ? 'Upload cancelled.'
      : fetchErrorMessage(err, 'Upload failed');
  } finally {
    isUploading.value = false;
    abort = null;
  }
}
</script>

<template>
  <UModal v-model:open="open" :dismissible="!isUploading" :ui="{ content: 'modal-sheet' }" :content="dialogContent">
    <template #content>
      <div class="modal-sheet-body max-h-[90vh] overflow-y-auto px-6 pt-6">
        <h2 :id="titleId" class="text-lg font-semibold text-highlighted">Upload to Workspace</h2>
        <p class="mt-0.5 mb-4 text-sm text-muted">
          Files are uploaded to <code class="font-mono">/workspace</code> in {{ containerName }}. Existing files with the same path are replaced.
        </p>

        <FileDropZone v-model="files" :disabled="isUploading" />

        <div v-if="isUploading" class="mt-4 space-y-1.5" data-testid="upload-progress">
          <UProgress :model-value="percent" size="sm" aria-label="Upload progress" />
          <p class="text-xs text-muted" role="status">
            Uploading… {{ percent }}% ({{ formatBytes(uploaded) }} of {{ formatBytes(total) }})
          </p>
        </div>

        <p v-if="uploadError" role="alert" class="mt-4 rounded-md bg-error/10 px-3 py-2 text-sm text-error">{{ uploadError }}</p>

        <div class="modal-sheet-footer sticky bottom-0 z-10 -mx-6 mt-6 flex flex-wrap gap-3 border-t border-default bg-default px-6 py-4">
          <UButton
            class="flex-1 justify-center"
            icon="i-lucide-upload"
            :loading="isUploading"
            :disabled="files.length === 0"
            @click="upload"
          >
            Upload {{ files.length > 0 ? `(${files.length} file${files.length !== 1 ? 's' : ''})` : '' }}
          </UButton>
          <UButton color="neutral" variant="outline" @click="close">
            {{ isUploading ? 'Cancel upload' : 'Cancel' }}
          </UButton>
        </div>
      </div>
    </template>
  </UModal>
</template>
