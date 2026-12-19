//   #region PUBLIC API

/**
 * Full kit surface for Node (API, Imperium apps, tests).
 * Browser / Angular UI must import via path alias to `index.browser.ts`
 * so `node:crypto` identity is never pulled into the client graph.
 */

export * from './api/envelope.js';
export * from './auth/types.js';
export * from './auth/principal.js';
export * from './auth/public-landing-flag.js';
export * from './contrast/pick-readable-text-color.js';
export * from './descriptors/api-data-source.js';
export * from './descriptors/ui-descriptor.js';
export * from './descriptors/ui-action.js';
export * from './descriptors/landing.js';
export * from './descriptors/feature-shell.js';
export * from './descriptors/view-list.js';
export * from './descriptors/option-lists.js';
export * from './descriptors/subtable.js';
export * from './descriptors/code-completions.js';
export * from './html/html-profile.js';
export * from './html/normalize-html.js';
export * from './html/sanitize-html.js';
export * from './icons/icon-names.js';
export * from './icons/subject-logos.js';
export * from './icons/coronium/index.js';
export * from './kirlet/manifest.js';
export * from './kirlet/manifest-validate.js';
export * from './kirlet/semver-lite.js';
export * from './kirlet/identity.js';
export * from './kirlet/schema.js';
export * from './kirlet/data-client.js';
export * from './kirlet/memory-data-client.js';
export * from './kirlet/http-data-client.js';
export * from './kirlet/router.js';
export * from './kirlet/http.js';
export * from './kirlet/errors.js';
export * from './kirlet/runtime-auth.js';
export * from './kirlet/runtime-config.js';
export * from './kirlet/file-store.js';
export * from './kirlet/nox-services.js';
export * from './kirlet/memory-nox-services.js';
export * from './kirlet/http-nox-services.js';
export * from './kirlet/subject-client.js';
export * from './kirlet/define-module.js';
export * from './kirlet/define-crud.js';
export * from './kirlet/define-kirlet.js';
export * from './kirlet/secret-field.js';
export * from './kirlet/webhook-inbox.js';
export * from './kirlet/canales-schema.js';
export * from './kirlet/connector-contract.js';
export * from './kirlet/connector-fake.js';
export * from './kirlet/connector-conformance.js';
export * from './kirlet/amazon-schema.js';
export * from './kirlet/amazon-lwa.js';
export * from './kirlet/amazon-spapi.js';
export * from './kirlet/amazon-conector.js';
export * from './kirlet/shopify-env.js';
export {
  SHOPIFY_TECHNICAL_ID,
  SHOPIFY_SCHEMA_VERSION,
  SHOPIFY_SLUG,
  TABLA_UBICACION_ALMACEN,
  TABLA_VARIANTE_SHOPIFY,
  TABLA_OPERACION_MASIVA,
  tabla_evento_shopify,
  tablas_shopify,
  shopify_schema_bundle,
  CAMPOS_SECRETOS_SHOPIFY,
  PERMISOS_SHOPIFY,
  WIDGETS_SHOPIFY,
} from './kirlet/shopify-schema.js';
export {
  ShopifyOAuthError,
  VersionCredencialError,
  crear_pkce,
  leer_state,
  canjear_codigo,
  renovar_token,
  token_por_vencer,
  CredencialesShopify,
  CandadoPorCuenta,
  state_oauth,
} from './kirlet/shopify-oauth.js';
export type {
  TokenShopify,
  FilaCredencial,
  VistaCredencial,
  OauthPendiente,
} from './kirlet/shopify-oauth.js';
export * from './kirlet/shopify-graphql.js';
export * from './kirlet/shopify-inventory.js';
export * from './kirlet/shopify-products.js';
export * from './kirlet/shopify-orders.js';
export * from './kirlet/shopify-fulfillment.js';
export * from './kirlet/shopify-bulk.js';
export { direccion_vencida, RETENCION_DIRECCION_DIAS } from './kirlet/shopify-webhooks.js';
export * from './kirlet/shopify-webhooks.js';
export * from './kirlet/shopify-connector.js';
export { TABLA_OAUTH_PENDIENTE } from './kirlet/amazon-schema.js';
export { firmar_state, url_autorizacion } from './kirlet/amazon-lwa.js';
export * from './kirlet/mercadolibre-schema.js';
export * from './kirlet/mercadolibre-oauth.js';
export * from './kirlet/mercadolibre-ml.js';
export * from './kirlet/mercadolibre-connector.js';
export * from './kirlet/mercadolibre-full.js';
export * from './kirlet/tienda-propia-schema.js';
export * from './kirlet/tienda-propia.js';
export * from './kirlet/serve.js';
export {
  define_kirlet as define_subject,
  define_kirlet as define_app,
} from './kirlet/define-kirlet.js';
export {
  serve_kirlet as serve_subject,
  serve_kirlet as serve_app,
  create_kirlet_test_context as create_subject_test_context,
} from './kirlet/serve.js';
export {
  assert_kirlet_conformance as assert_subject_conformance,
} from './kirlet/conformance.js';
export type {
  KirletTableDecl as SubjectTableDecl,
  KirletColumnDecl as SubjectColumnDecl,
  KirletSchemaBundle as SubjectSchemaBundle,
} from './kirlet/schema.js';
export type { KirletPageDecl as SubjectPageDecl } from './kirlet/define-module.js';
export { KirletDataClient as SubjectDataClient } from './kirlet/data-client.js';
export * from './kirlet/conformance.js';
export * from './kirlet/widgets.js';
export * from './platform/realms.js';
export * from './tags/types.js';

//   #endregion PUBLIC API
