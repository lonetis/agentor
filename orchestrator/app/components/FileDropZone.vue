<script setup lang="ts">
const props = withDefaults(defineProps<{
  modelValue: File[];
  /** Several files (workspace upload) or exactly one (worker import). */
  multiple?: boolean;
  /** `accept` of the file picker, e.g. `.tar,application/x-tar`. */
  accept?: string;
  /** Offer a folder picker and accept dropped folders (multi-file mode only). */
  folders?: boolean;
  /** Accessible name of the drop zone. */
  label?: string;
  /** Main text inside the zone. */
  title?: string;
  /** `data-testid` of the file input (tests set files on it directly). */
  inputTestId?: string;
  disabled?: boolean;
}>(), {
  multiple: true,
  accept: undefined,
  folders: true,
  label: 'Choose files to upload',
  title: 'Drop files or folders here',
  inputTestId: undefined,
  disabled: false,
});

const emit = defineEmits<{
  'update:modelValue': [files: File[]];
}>();

const isDragOver = ref(false);
const filesInputRef = ref<HTMLInputElement | null>(null);
const folderInputRef = ref<HTMLInputElement | null>(null);

const { isTouch } = useDevice();
// Phones have no folder picker; a directory-only input would leave them unable
// to pick anything, so files are the default and folders an extra option.
const supportsFolderPicker = 'webkitdirectory' in HTMLInputElement.prototype;
const showFolderPicker = computed(() => props.multiple && props.folders && supportsFolderPicker);

function openFilesPicker() {
  if (props.disabled) return;
  filesInputRef.value?.click();
}

function openFolderPicker() {
  if (props.disabled) return;
  folderInputRef.value?.click();
}

// Reset native file inputs when files are cleared externally (e.g., modal close)
// so re-uploading the same files will trigger the change event again
watch(() => props.modelValue, (val) => {
  if (val.length > 0) return;
  if (filesInputRef.value) filesInputRef.value.value = '';
  if (folderInputRef.value) folderInputRef.value.value = '';
});

/** Add files to the selection — a single-file zone keeps only the newest. */
function addFiles(files: File[]) {
  if (files.length === 0) return;
  emit('update:modelValue', props.multiple ? [...props.modelValue, ...files] : [files[0]!]);
}

function onDragOver(e: DragEvent) {
  e.preventDefault();
  if (!props.disabled) isDragOver.value = true;
}

function onDragLeave() {
  isDragOver.value = false;
}

function onDrop(e: DragEvent) {
  e.preventDefault();
  isDragOver.value = false;
  if (!e.dataTransfer || props.disabled) return;

  const items = e.dataTransfer.items;
  if (items && props.multiple && props.folders) {
    const entries: FileSystemEntry[] = [];
    for (let i = 0; i < items.length; i++) {
      const entry = items[i]?.webkitGetAsEntry();
      if (entry) entries.push(entry);
    }
    if (entries.length > 0) {
      collectEntries(entries).then(addFiles);
      return;
    }
  }

  // Plain file list (single-file mode, or no folder support)
  addFiles(Array.from(e.dataTransfer.files));
}

async function collectEntries(entries: FileSystemEntry[]): Promise<File[]> {
  const files: File[] = [];

  async function processEntry(entry: FileSystemEntry, path: string) {
    if (entry.isFile) {
      const file = await new Promise<File>((resolve) => {
        (entry as FileSystemFileEntry).file((f) => {
          resolve(new File([f], path + f.name, { type: f.type, lastModified: f.lastModified }));
        });
      });
      files.push(file);
    } else if (entry.isDirectory) {
      const dirReader = (entry as FileSystemDirectoryEntry).createReader();
      const subEntries = await readAllEntries(dirReader);
      for (const sub of subEntries) {
        await processEntry(sub, path + entry.name + '/');
      }
    }
  }

  for (const entry of entries) {
    await processEntry(entry, '');
  }
  return files;
}

// readEntries returns at most 100 entries per call; must loop
async function readAllEntries(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  const all: FileSystemEntry[] = [];
  let batch: FileSystemEntry[];
  do {
    batch = await new Promise<FileSystemEntry[]>((resolve) => reader.readEntries(resolve));
    all.push(...batch);
  } while (batch.length > 0);
  return all;
}

function onFileInput(e: Event) {
  const input = e.target as HTMLInputElement;
  if (!input.files) return;
  const files = Array.from(input.files).map((f) => {
    // Folder picks carry the path inside the folder; keep it as the name so the
    // upload recreates the structure. Plain picks keep the original File (a
    // copy would read a multi-GB bundle into a new object for nothing).
    const path = (f as File & { webkitRelativePath?: string }).webkitRelativePath;
    return path ? new File([f], path, { type: f.type, lastModified: f.lastModified }) : f;
  });
  addFiles(files);
  input.value = '';
}

function removeFile(idx: number) {
  const updated = [...props.modelValue];
  updated.splice(idx, 1);
  emit('update:modelValue', updated);
}

function clearAll() {
  emit('update:modelValue', []);
}

const totalSize = computed(() => props.modelValue.reduce((sum, f) => sum + f.size, 0));

const pickHint = computed(() => {
  const noun = props.multiple ? 'files' : 'a file';
  return isTouch.value ? `Tap to choose ${noun}` : `or click to choose ${noun}`;
});
</script>

<template>
  <div>
    <div
      role="button"
      :tabindex="disabled ? -1 : 0"
      :aria-label="label"
      :aria-disabled="disabled || undefined"
      class="rounded-lg border-2 border-dashed p-4 text-center transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
      :class="[
        isDragOver ? 'border-primary bg-primary/10' : 'border-default hover:border-accented',
        disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
      ]"
      @dragover="onDragOver"
      @dragleave="onDragLeave"
      @drop="onDrop"
      @click="openFilesPicker"
      @keydown.enter.prevent="openFilesPicker"
      @keydown.space.prevent="openFilesPicker"
    >
      <input
        ref="filesInputRef"
        type="file"
        :multiple="multiple"
        :accept="accept"
        :data-testid="inputTestId"
        class="hidden"
        @change="onFileInput"
      />
      <UIcon name="i-lucide-cloud-upload" class="mx-auto mb-1.5 size-6 text-dimmed" />
      <p class="text-sm text-default">{{ title }}</p>
      <p class="mt-0.5 text-xs text-muted">{{ pickHint }}</p>
    </div>

    <div v-if="showFolderPicker" class="mt-1.5 text-center">
      <input
        ref="folderInputRef"
        type="file"
        multiple
        webkitdirectory
        class="hidden"
        @change="onFileInput"
      />
      <button
        type="button"
        class="rounded text-xs text-primary hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary pointer-coarse:py-1.5"
        :disabled="disabled"
        @click="openFolderPicker"
      >
        Choose a folder
      </button>
    </div>

    <div v-if="modelValue.length > 0" class="mt-2">
      <div class="mb-1 flex items-center justify-between">
        <span class="text-xs text-muted">
          {{ modelValue.length }} file{{ modelValue.length !== 1 ? 's' : '' }} ({{ formatBytes(totalSize) }})
        </span>
        <UButton size="xs" color="neutral" variant="link" :disabled="disabled" @click="clearAll">
          {{ multiple ? 'Clear all' : 'Clear' }}
        </UButton>
      </div>
      <div class="max-h-32 space-y-0.5 overflow-y-auto">
        <div
          v-for="(file, idx) in modelValue"
          :key="idx"
          class="group flex items-center justify-between rounded px-2 py-0.5 text-xs text-muted hover:bg-elevated"
        >
          <span class="mr-2 truncate" :title="file.name">{{ file.name }}</span>
          <button
            type="button"
            :aria-label="`Remove ${file.name}`"
            :disabled="disabled"
            class="shrink-0 text-dimmed opacity-0 hover:text-default focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:p-1.5 pointer-coarse:opacity-100"
            @click.stop="removeFile(idx)"
          >
            <UIcon name="i-lucide-x" class="size-3.5" />
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
