/*!
 * Copyright (c) 2026-present, Vanilagy and contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import type { Transferable as NodeTransferable, Worker as NodeWorker } from 'node:worker_threads';
import wasmBinaryString from '../build/lib.wasm?inline-binary';
import { OutOfMemoryError, WorkerStartError } from './errors.js';
import { MessageType, type WorkerMessage, type WorkerReply } from './messages.js';
import { assert, AsyncMutex, identity } from './misc.js';
import { initWasmModule, type WasmExports } from './wasm.js';
import workerSource from './worker?inline-worker';

let wasmBinary: Uint8Array<ArrayBuffer> | null = null;
export const getWasmBinary = () => {
    if (wasmBinary) {
        return wasmBinary;
    }

    // Each character in the string maps 1:1 to a byte
    wasmBinary = new Uint8Array(wasmBinaryString.length);
    for (let i = 0; i < wasmBinaryString.length; i++) {
        wasmBinary[i] = wasmBinaryString.charCodeAt(i);
    }

    return wasmBinary;
};

export const createWorker = async () => {
    const workerUrl = (globalThis as Record<symbol, unknown>)[Symbol.for('turbores:workerUrl')];
    if (workerUrl !== undefined && typeof workerUrl !== 'string' && !(workerUrl instanceof URL)) {
        throw new TypeError('globalThis[Symbol.for(\'turbores:workerUrl\')], when provided, must be a string or URL.');
    }

    // Bun's web Worker is flaky, so don't use Worker for it
    if (typeof Worker !== 'undefined' && !('Bun' in globalThis)) {
        // Browsers and Deno: spin up a module worker straight from the inlined source
        let url = workerUrl;
        if (url === undefined) {
            const blob = new Blob([workerSource], { type: 'text/javascript' });
            url = URL.createObjectURL(blob);
        }

        // The constructor itself throws for some bad URLs, like cross-origin ones
        try {
            return new WorkerWrapper(new Worker(url, { type: 'module' }), null);
        } catch (error) {
            return new WorkerStartError(`A worker failed to start: ${String(error)}`);
        }
    }

    // Node and Bun: there is no (usable) web Worker, so use worker_threads
    // Weird dynamic import so that bundlers don't mess with it
    const worker_threads = await import(/* @vite-ignore */ 'node:' + identity('worker_threads')) as
        typeof import('node:worker_threads');

    try {
        return new WorkerWrapper(
            null,
            workerUrl !== undefined
                ? new worker_threads.Worker(workerUrl)
                : new worker_threads.Worker(workerSource, { eval: true }),
        );
    } catch (error) {
        return new WorkerStartError(`A worker failed to start: ${String(error)}`);
    }
};

// Provides a single worker interface over both web workers and node:worker_threads workers
export class WorkerWrapper {
    private wrappedListeners = new Map<(event: { data: unknown }) => void, (data: unknown) => void>();

    constructor(
        private webWorker: Worker | null,
        private nodeWorker: NodeWorker | null,
    ) {}

    postMessage(message: unknown, transferables?: Transferable[]) {
        if (this.webWorker) {
            this.webWorker.postMessage(message, { transfer: transferables ?? [] });
        } else {
            this.nodeWorker!.postMessage(message, (transferables ?? []) as NodeTransferable[]);
        }
    }

    addEventListener(type: 'message', listener: (event: { data: unknown }) => void, options?: { once?: boolean }) {
        if (this.webWorker) {
            this.webWorker.addEventListener(type, listener, options);
        } else {
            const wrapped = (data: unknown) => listener({ data });
            this.wrappedListeners.set(listener, wrapped);

            if (options?.once) {
                this.nodeWorker!.once(type, wrapped);
            } else {
                this.nodeWorker!.on(type, wrapped);
            }
        }
    }

    onError(listener: (message: string) => void) {
        if (this.webWorker) {
            this.webWorker.addEventListener('error', event => listener(event.message));
        } else {
            this.nodeWorker!.on('error', (error: Error) => listener(error.message));
        }
    }

    removeEventListener(type: 'message', listener: (event: { data: unknown }) => void) {
        if (this.webWorker) {
            this.webWorker.removeEventListener(type, listener);
        } else {
            this.nodeWorker!.off(type, this.wrappedListeners.get(listener)!);
            this.wrappedListeners.delete(listener);
        }
    }

    terminate() {
        if (this.webWorker) {
            this.webWorker.terminate();
        } else {
            void this.nodeWorker!.terminate();
        }
    }
}

const runtimeFinalizationRegistry = new FinalizationRegistry((workers: WorkerWrapper[]) => {
    for (const worker of workers) {
        worker.terminate();
    }
});

export const getConcurrency = async (): Promise<number> => {
    if (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) {
        return navigator.hardwareConcurrency;
    }

    // Fallback for server-side environments without `navigator`
    // Weird dynamic import so that bundlers don't mess with it
    const os = await import(/* @vite-ignore */ 'node:' + identity('os')) as typeof import('node:os');
    return os.availableParallelism?.() ?? os.cpus().length;
};

let sharedMemoryRuntimeRef: WeakRef<SharedMemoryRuntime> | null = null;
const getSharedMemoryRuntimeMutex = new AsyncMutex();

export const getSharedMemoryRuntime = async () => {
    const release = await getSharedMemoryRuntimeMutex.acquire();

    try {
        if (sharedMemoryRuntimeRef) {
            const runtime = sharedMemoryRuntimeRef.deref();
            if (runtime) {
                return runtime;
            }
        }

        const runtime = await SharedMemoryRuntime.init();
        sharedMemoryRuntimeRef = new WeakRef(runtime);

        return runtime;
    } finally {
        release();
    }
};

let messagePassingRuntimeRef: WeakRef<MessagePassingRuntime> | null = null;

export const getMessagePassingRuntime = () => {
    let runtime = messagePassingRuntimeRef?.deref();
    if (!runtime) {
        runtime = new MessagePassingRuntime();
        messagePassingRuntimeRef = new WeakRef(runtime);
    }

    return runtime;
};

abstract class Runtime {
    workers: WorkerWrapper[] = [];
    // The number of decoders currently using this runtime
    refCount = 0;

    constructor() {
        runtimeFinalizationRegistry.register(this, this.workers, this);
    }

    ref() {
        this.refCount++;
    }

    unref() {
        this.refCount--;

        // In browsers, idle workers don't block anything, so we leave the runtime around and let GC clean it up lazily.
        // Everywhere else (Node, Bun, Deno), alive workers keep the process from exiting, so destroy the runtime as
        // soon as it loses its last decoder.
        const isBrowser = typeof window !== 'undefined' && typeof document !== 'undefined';
        if (!isBrowser && this.refCount === 0) {
            this.destroy();
        }
    }

    protected destroy() {
        for (const worker of this.workers) {
            worker.terminate();
        }
        this.workers.length = 0;

        runtimeFinalizationRegistry.unregister(this);
    }
}

export class SharedMemoryRuntime extends Runtime {
    constructor(
        public memory: WebAssembly.Memory,
        public exports: WasmExports,
    ) {
        super();
    }

    static async init() {
        const memory = new WebAssembly.Memory({ initial: 32, maximum: 65536, shared: true });
        const exports = await initWasmModule(getWasmBinary(), memory);

        const mainThreadTls = exports.allocateThreadLocalState(exports.__tls_size.value, exports.__tls_align.value);
        if (mainThreadTls === 0) {
            throw new Error('Failed to allocate thread-local state.');
        }
        exports.__wasm_init_tls(mainThreadTls);

        const isBrowserMainThread
            = typeof window !== 'undefined'
                && typeof document !== 'undefined'
                && self === window;
        exports.setIsBrowserMainThread(Number(isBrowserMainThread));

        return new SharedMemoryRuntime(memory, exports);
    }

    async ensureWorkers(count: number) {
        // Start however many workers are missing
        const startedWorkers: { worker: WorkerWrapper; reply: Promise<WorkerReply | WorkerStartError> }[] = [];
        let failure: WorkerStartError | null = null;
        while (this.workers.length + startedWorkers.length < count) {
            const stackPointer = this.exports.allocateWorkerStack();
            const tlsPointer = this.exports.allocateThreadLocalState(
                this.exports.__tls_size.value,
                this.exports.__tls_align.value,
            );
            if (stackPointer === 0 || tlsPointer === 0) {
                throw new Error('Failed to allocate worker stack or thread-local state.');
            }

            const worker = await createWorker();
            if (worker instanceof WorkerStartError) {
                failure = worker;
                break;
            }

            worker.postMessage({
                type: MessageType.SharedMemoryInit,
                wasmBinary: getWasmBinary(),
                memory: this.memory,
                stackPointer,
                tlsPointer,
            } satisfies WorkerMessage);

            startedWorkers.push({ worker, reply: waitForInitReply(worker) });
        }

        // Wait for all of them to come up. The ones that did are kept, since they're already part of the thread pool.
        for (const { worker, reply } of startedWorkers) {
            const result = await reply;
            if (result instanceof WorkerStartError) {
                worker.terminate();
                failure = result;
            } else {
                assert(result.type === MessageType.Ready);
                this.workers.push(worker);
            }
        }

        return failure;
    }

    protected override destroy() {
        super.destroy();

        // Make sure the next decoder gets a fresh runtime
        sharedMemoryRuntimeRef = null;
    }
}

export class MessagePassingRuntime extends Runtime {
    // How many packets each worker currently has in flight
    workerLoad: number[] = [];
    nextRequestId = 0;
    nextDecoderId = 0;
    registeredDecoders = new Map<number, {
        bitDepth: number;
        allowedOutputFormats: number;
        log2Scale: number;
    }>();

    registerDecoder(decoderId: number, bitDepth: number, allowedOutputFormats: number, log2Scale: number) {
        this.registeredDecoders.set(decoderId, { bitDepth, allowedOutputFormats, log2Scale });

        for (const worker of this.workers) {
            worker.postMessage({
                type: MessageType.CreateDecoder,
                decoderId,
                bitDepth,
                allowedOutputFormats,
                log2Scale,
            } satisfies WorkerMessage);
        }
    }

    unregisterDecoder(decoderId: number) {
        this.registeredDecoders.delete(decoderId);

        for (const worker of this.workers) {
            worker.postMessage({
                type: MessageType.CloseDecoder,
                decoderId,
            } satisfies WorkerMessage);
        }
    }

    async ensureWorkers(count: number) {
        const missing = count - this.workers.length;
        if (missing <= 0) {
            return;
        }

        const results = await Promise.all(
            Array.from({ length: missing }, async () => {
                const worker = await createWorker();
                if (worker instanceof WorkerStartError) {
                    return worker;
                }

                worker.postMessage({
                    type: MessageType.MessagePassingInit,
                    wasmBinary: getWasmBinary(),
                } satisfies WorkerMessage);

                const reply = await waitForInitReply(worker);
                if (reply instanceof WorkerStartError) {
                    worker.terminate();
                    return reply;
                }
                if (reply.type === MessageType.InitOutOfMemoryError) {
                    worker.terminate();
                    return new OutOfMemoryError(reply.message);
                }

                return worker;
            }),
        );

        const failure = results.find(
            (result): result is OutOfMemoryError | WorkerStartError => result instanceof Error,
        );
        if (failure) {
            for (const result of results) {
                if (!(result instanceof Error)) {
                    result.terminate();
                }
            }

            return failure;
        }

        for (const worker of results as WorkerWrapper[]) {
            this.workers.push(worker);
            this.workerLoad.push(0);

            // Bring the fresh worker up to speed with every decoder that already exists
            for (const [decoderId, { bitDepth, allowedOutputFormats, log2Scale }] of this.registeredDecoders) {
                worker.postMessage({
                    type: MessageType.CreateDecoder,
                    decoderId,
                    bitDepth,
                    allowedOutputFormats,
                    log2Scale,
                } satisfies WorkerMessage);
            }
        }
    }

    protected override destroy() {
        super.destroy();

        // Make sure the next decoder gets a fresh runtime
        messagePassingRuntimeRef = null;
    }
}

// Waits for the worker's reply to its init message, or for the worker to fail to start
const waitForInitReply = (worker: WorkerWrapper) => new Promise<WorkerReply | WorkerStartError>((resolve) => {
    worker.addEventListener('message', (event) => {
        const reply = event.data as WorkerReply;
        if (reply.type === MessageType.InitError) {
            resolve(new WorkerStartError(`A worker failed to start: ${reply.message}`));
        } else {
            resolve(reply);
        }
    }, { once: true });

    worker.onError((message) => {
        resolve(new WorkerStartError(message ? `A worker failed to start: ${message}` : undefined));
    });
});
