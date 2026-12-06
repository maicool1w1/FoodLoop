// Trazas distribuidas con OpenTelemetry; la exportación OTLP es opcional.
try {
  if (process.env.OTEL_ENABLED !== 'false') {
    const { NodeSDK } = require('@opentelemetry/sdk-node');
    const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node');
    const options = {
      serviceName: process.env.SERVICE_NAME || 'foodloop',
      instrumentations: [getNodeAutoInstrumentations({ '@opentelemetry/instrumentation-fs': { enabled: false } })],
    };
    if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
      const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
      options.traceExporter = new OTLPTraceExporter({ url: `${process.env.OTEL_EXPORTER_OTLP_ENDPOINT.replace(/\/+$/, '')}/v1/traces` });
    }
    const sdk = new NodeSDK(options);
    sdk.start();
    process.on('SIGTERM', () => sdk.shutdown().catch(() => {}));
  }
} catch (e) {
  console.error(JSON.stringify({ level: 'error', service: process.env.SERVICE_NAME || 'foodloop', msg: 'OpenTelemetry initialization failed', error: e.message }));
}
