/*!
 * Copyright (c) 2026-present, Vanilagy and contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { ErrorCode } from './errors.js';
import { readFrameContents } from './frame.js';
import { MessageType, type WorkerMessage, type WorkerReply } from './messages.js';
import { assert, decodeUtf8 } from './misc.js';
import { initWasmModule, type WasmExports } from './wasm.js';

let messagePassingState: {
    exports: WasmExports;
    memory: WebAssembly.Memory;
    // One WASM decoder per main-thread decoder, keyed by its id
    decoders: Map<number, number>;
    // A single Frame is enough: decodes within a worker are serialized, so they take turns using it
    frame: number;
} | null = null;

const onMessage = async (message: WorkerMessage) => {
    switch (message.type) {
        case MessageType.SharedMemoryInit: {
            const exports = await initWasmModuleOrReportFailure(message.wasmBinary, message.memory);
            if (!exports) {
                return;
            }

            exports.__stack_pointer.value = message.stackPointer;
            exports.__wasm_init_tls(message.tlsPointer);
            exports.setIsBrowserMainThread(Number(false));

            sendMessage({ type: MessageType.Ready });

            // Start the worker. This function will run forever.
            exports.startWorker();

            throw new Error('Unexpected worker termination.');
        }

        case MessageType.MessagePassingInit: {
            // We only keep one frame around, so 512 MiBs of memory is plenty
            const memory = new WebAssembly.Memory({ initial: 32, maximum: 8192, shared: true });
            const exports = await initWasmModuleOrReportFailure(message.wasmBinary, memory);
            if (!exports) {
                return;
            }

            const tlsPointer = exports.allocateThreadLocalState(exports.__tls_size.value, exports.__tls_align.value);
            if (tlsPointer === 0) {
                sendMessage({
                    type: MessageType.InitOutOfMemoryError,
                    message: 'Failed to allocate thread-local state.',
                });

                return;
            }
            exports.__wasm_init_tls(tlsPointer);
            exports.setIsBrowserMainThread(Number(false));

            const frame = exports.createFrame();
            if (frame === 0) {
                sendMessage({
                    type: MessageType.InitOutOfMemoryError,
                    message: 'Failed to create frame.',
                });

                return;
            }

            messagePassingState = { exports, memory, decoders: new Map(), frame };
            sendMessage({ type: MessageType.Ready });

            return;
        }

        case MessageType.CreateDecoder: {
            assert(messagePassingState);
            const { exports } = messagePassingState;
            const { decoderId, bitDepth, allowedOutputFormats, log2Scale } = message;

            // Concurrency 0 = decode synchronously, since each worker is itself one unit of parallelism
            const decoder = exports.createDecoder(0, bitDepth, allowedOutputFormats, log2Scale);
            if (decoder === 0) {
                // Leave it unregistered and fail later
                return;
            }

            messagePassingState.decoders.set(decoderId, decoder);

            return;
        }

        case MessageType.CloseDecoder: {
            assert(messagePassingState);
            const { exports, decoders } = messagePassingState;

            const decoder = decoders.get(message.decoderId);
            if (decoder !== undefined) {
                exports.closeDecoder(decoder);
                decoders.delete(message.decoderId);
            }

            return;
        }

        case MessageType.Decode: {
            assert(messagePassingState);
            const { exports, memory, decoders, frame } = messagePassingState;
            const { id, decoderId, packet, frameBuffer: buffer } = message;

            const decoder = decoders.get(decoderId);
            if (decoder === undefined) {
                sendMessage({
                    type: MessageType.DecodeError,
                    id,
                    code: ErrorCode.OutOfMemory,
                });

                return;
            }

            const packetPtr = exports.allocatePacket(decoder, packet.byteLength, 0);
            if (packetPtr === 0) {
                sendMessage({
                    type: MessageType.DecodeError,
                    id,
                    code: ErrorCode.OutOfMemory,
                });

                return;
            }
            new Uint8Array(memory.buffer).set(packet, packetPtr);

            const code = exports.decodePacket(decoder, frame, 0);
            if (code < 0) {
                let errorMessage: string | undefined = undefined;
                const messagePtr = exports.getErrorMessagePtr(decoder);
                if (messagePtr !== 0) {
                    const size = exports.getErrorMessageSize(decoder);
                    errorMessage = decodeUtf8(new Uint8Array(memory.buffer, messagePtr, size));
                }

                sendMessage({
                    type: MessageType.DecodeError,
                    id,
                    code,
                    message: errorMessage,
                });

                return;
            }

            const contents = readFrameContents(exports, memory, frame, decoder);

            // Copy the frame data out of the WASM memory, reusing the buffer that was sent along if it has the right
            // size. Frames of constant size therefore cause no allocations: their buffer just ping-pongs between this
            // worker and the main thread.
            const outBuffer = buffer && buffer.byteLength === contents.frameData.byteLength
                ? buffer
                : new ArrayBuffer(contents.frameData.byteLength);
            const out = new Uint8Array(outBuffer);
            out.set(contents.frameData);
            contents.frameData = out;

            sendMessage({
                type: MessageType.Decoded,
                id,
                contents,
            }, [outBuffer]);

            return;
        }
    }
};

const initWasmModuleOrReportFailure = async (wasmBinary: Uint8Array<ArrayBuffer>, memory: WebAssembly.Memory) => {
    try {
        return await initWasmModule(wasmBinary, memory);
    } catch (error) {
        sendMessage({
            type: MessageType.InitError,
            message: String(error),
        });

        return null;
    }
};

const sendMessage = (message: WorkerReply, transferables?: Transferable[]) => {
    if (parentPort) {
        parentPort.postMessage(message, transferables ?? []);
    } else {
        self.postMessage(message, { transfer: transferables ?? [] });
    }
};

// This file runs both as a web worker (browser, Deno) and as a node:worker_threads worker (Node, Bun), so hook up
// whichever messaging API the environment provides
let parentPort: {
    postMessage: (data: unknown, transferables?: Transferable[]) => void;
    on: (event: string, listener: (data: never) => void) => void;
} | null = null;

try {
    // We're in Node.js (or a runtime that mimics it)
    // eslint-disable-next-line @stylistic/max-len
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-member-access
    parentPort = require('node:worker_threads').parentPort;
} catch {
    // No require available: either we're a web worker (browser, Deno), or Node.js is running the standalone worker file
    // as an ES module
    if (!('WorkerGlobalScope' in globalThis)) {
        parentPort = process.getBuiltinModule('node:worker_threads').parentPort as typeof parentPort;
    }
}

if (parentPort) {
    // eslint-disable-next-line @typescript-eslint/no-misused-promises
    parentPort.on('message', onMessage);
} else {
    self.addEventListener('message', event => void onMessage(event.data as WorkerMessage));
}
