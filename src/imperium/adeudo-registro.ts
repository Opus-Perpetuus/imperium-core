/**
 * Agua e infracciones siguen en el núcleo porque el lookup viejo ya vivía
 * ahí. Los demás módulos se registran solos, desde su subject, si el
 * checkout trae src/adeudo-registrar.ts. Este archivo no calcula consultas.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import './adeudo-proveedor-infraccion.ts';
import './adeudo-proveedor-agua.ts';

const workspace = fileURLToPath(new URL('../../../../workspace/', import.meta.url));

if (existsSync(workspace)) {
	for (const name of readdirSync(workspace)) {
		if (!name.startsWith('imperium-subject-')) continue;
		const registrar = join(workspace, name, 'src', 'adeudo-registrar.ts');
		if (!existsSync(registrar)) continue;
		await import(pathToFileURL(registrar).href);
	}
}
