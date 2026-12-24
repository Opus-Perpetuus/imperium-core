/**
 * Agua, infracciones, consulta pública e ingresos se registran aquí.
 * La imagen del núcleo no monta workspace/, así que un adeudo-registrar.ts
 * del subject no llega a este proceso.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import './adeudo-proveedor-infraccion.ts';
import './adeudo-proveedor-agua.ts';
import './adeudo-proveedor-consulta.ts';
import './adeudo-proveedor-ingresos.ts';

const workspace = fileURLToPath(new URL('../../../../workspace/', import.meta.url));

if (existsSync(workspace)) {
	for (const name of readdirSync(workspace)) {
		if (!name.startsWith('imperium-subject-')) continue;
		const registrar = join(workspace, name, 'src', 'adeudo-registrar.ts');
		if (!existsSync(registrar)) continue;
		await import(pathToFileURL(registrar).href);
	}
}
