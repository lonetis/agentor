/** Upload progress of `uploadWithProgress`. */
export interface UploadProgress {
  /** Bytes sent so far. */
  loaded: number;
  /** Total bytes (0 when the browser can't tell). */
  total: number;
}

export interface UploadOptions {
  method?: 'POST' | 'PUT';
  /** `File`, `Blob` or `FormData`. A raw File is streamed by the browser
   * without being read into memory, which matters for multi-GB bundles. */
  body: XMLHttpRequestBodyInit;
  headers?: Record<string, string>;
  onProgress?: (progress: UploadProgress) => void;
  /** Called once every byte has been sent — the server may still be working. */
  onUploaded?: () => void;
  signal?: AbortSignal;
}

/** Error thrown by `uploadWithProgress`. Shaped like an ofetch error (`data`,
 * `statusCode`, `statusMessage`) so `fetchErrorMessage` reads it the same way. */
export class UploadError extends Error {
  statusCode: number;
  statusMessage: string;
  data: unknown;
  aborted: boolean;

  constructor(message: string, opts: { statusCode?: number; data?: unknown; aborted?: boolean } = {}) {
    super(message);
    this.name = 'UploadError';
    this.statusCode = opts.statusCode ?? 0;
    this.statusMessage = message;
    this.data = opts.data;
    this.aborted = opts.aborted ?? false;
  }
}

/**
 * Upload a request body with progress events — `$fetch` (fetch) cannot report
 * upload progress, XMLHttpRequest can. Same-origin, so the session cookie is
 * sent and the browser adds the `Origin` header the API's CSRF check needs.
 * Resolves with the parsed JSON response; rejects with an `UploadError`.
 */
export function uploadWithProgress<T>(url: string, options: UploadOptions): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(options.method ?? 'POST', url);
    xhr.setRequestHeader('Accept', 'application/json');
    for (const [name, value] of Object.entries(options.headers ?? {})) xhr.setRequestHeader(name, value);

    xhr.upload.onprogress = (e) => {
      options.onProgress?.({ loaded: e.loaded, total: e.lengthComputable ? e.total : 0 });
    };
    xhr.upload.onload = () => options.onUploaded?.();

    xhr.onload = () => {
      let data: unknown = undefined;
      if (xhr.responseText) {
        try {
          data = JSON.parse(xhr.responseText);
        } catch {
          data = xhr.responseText;
        }
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data as T);
        return;
      }
      const body = data as { statusMessage?: string; message?: string } | undefined;
      const message = (typeof body === 'object' && (body?.statusMessage || body?.message))
        || xhr.statusText
        || `Request failed with status ${xhr.status}`;
      reject(new UploadError(message, { statusCode: xhr.status, data }));
    };
    xhr.onerror = () => reject(new UploadError('Network error — the server could not be reached'));
    xhr.onabort = () => reject(new UploadError('Upload cancelled', { aborted: true }));

    if (options.signal) {
      if (options.signal.aborted) {
        reject(new UploadError('Upload cancelled', { aborted: true }));
        return;
      }
      options.signal.addEventListener('abort', () => xhr.abort(), { once: true });
    }

    xhr.send(options.body);
  });
}
