/**
 * Hilo de QR para lotes de impresión (#510): el mismo `qr_payload_to_data_url`
 * (mismos bytes), fuera del hilo principal. Lo usa el pool de report-qr.ts.
 */
import { qr_payload_to_data_url } from './report-qr.ts';

declare const self: Worker;

self.onmessage = async (event: MessageEvent<{ id: number; payload: string }>) => {
	const { id, payload } = event.data;
	try {
		self.postMessage({ id, url: await qr_payload_to_data_url(payload) });
	} catch (err) {
		self.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
	}
};
