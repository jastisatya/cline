import type {
	BasicLogger,
	ITelemetryService,
	OpenTelemetryClientConfig,
	TelemetryMetadata,
	TelemetryProperties,
} from "@cline/shared";
import { metrics, type Tracer, trace } from "@opentelemetry/api";
import { logs } from "@opentelemetry/api-logs";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { LoggerProvider } from "@opentelemetry/sdk-logs";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import {
	ATTR_SERVICE_NAME,
	ATTR_SERVICE_VERSION,
} from "@opentelemetry/semantic-conventions";
import { resolveCoreDistinctId } from "./distinct-id";
import {
	OpenTelemetryAdapter,
	type OpenTelemetryAdapterOptions,
} from "./OpenTelemetryAdapter";
import { TelemetryService } from "./TelemetryService";

type OpenTelemetryExporterKind = "console" | "otlp";

class OptedOutTelemetryService implements ITelemetryService {
	private distinctId?: string;
	private metadata: Partial<TelemetryMetadata>;
	private commonProperties: TelemetryProperties;

	constructor(
		options: {
			metadata?: Partial<TelemetryMetadata>;
			distinctId?: string;
			commonProperties?: TelemetryProperties;
		} = {},
	) {
		this.distinctId = options.distinctId;
		this.metadata = { ...(options.metadata ?? {}) };
		this.commonProperties = { ...(options.commonProperties ?? {}) };
	}

	setDistinctId(distinctId?: string): void {
		this.distinctId = distinctId;
	}
	setMetadata(metadata: Partial<TelemetryMetadata>): void {
		this.metadata = { ...metadata };
	}
	updateMetadata(metadata: Partial<TelemetryMetadata>): void {
		this.metadata = {
			...this.metadata,
			...metadata,
		};
	}
	setCommonProperties(properties: TelemetryProperties): void {
		this.commonProperties = { ...properties };
	}
	updateCommonProperties(properties: TelemetryProperties): void {
		this.commonProperties = {
			...this.commonProperties,
			...properties,
		};
	}
	isEnabled(): boolean {
		return false;
	}
	capture(input: { properties?: TelemetryProperties }): void {
		this.resolveProperties(input.properties);
	}
	captureRequired(_event: string, properties?: TelemetryProperties): void {
		this.resolveProperties(properties);
	}
	recordCounter(): void {}
	recordHistogram(): void {}
	recordGauge(): void {}
	async flush(): Promise<void> {}
	async dispose(): Promise<void> {}

	private resolveProperties(
		properties?: TelemetryProperties,
	): TelemetryProperties {
		const scopedDistinctId =
			typeof properties?.distinct_id === "string" &&
			properties.distinct_id.trim()
				? properties.distinct_id.trim()
				: this.distinctId;
		const resolved = {
			...this.commonProperties,
			...this.metadata,
			...properties,
			...(scopedDistinctId ? { distinct_id: scopedDistinctId } : {}),
		};
		return Object.fromEntries(
			Object.entries(resolved).filter(([, value]) => value !== undefined),
		);
	}
}

export interface OpenTelemetryProviderOptions
	extends Omit<
		OpenTelemetryClientConfig,
		"enabled" | "logsExporter" | "metricsExporter" | "tracesExporter"
	> {
	serviceName?: string;
	serviceVersion?: string;
	/**
	 * Extra OTel resource attributes stamped on every span, log, and metric
	 * this provider exports (collectors surface them as
	 * `resourceAttributes.*`). For process-level facts such as which client
	 * started a shared hub daemon; per-event metadata belongs on the event.
	 */
	resourceAttributes?: Record<string, string | number | boolean>;
	enabled?: boolean;
	logsExporter?: string | OpenTelemetryExporterKind[];
	metricsExporter?: string | OpenTelemetryExporterKind[];
	tracesExporter?: string | OpenTelemetryExporterKind[];
	metricExportIntervalMs?: number;
	logMaxQueueSize?: number;
	logBatchSize?: number;
	logBatchTimeoutMs?: number;
}

export interface CreateOpenTelemetryTelemetryServiceOptions
	extends OpenTelemetryProviderOptions,
		Pick<
			OpenTelemetryAdapterOptions,
			"name" | "distinctId" | "commonProperties"
		> {
	metadata: TelemetryMetadata;
	logger?: BasicLogger;
	/**
	 * Skip the automatic `telemetry.provider_created` event during construction
	 * and expose it as {@link ConfiguredTelemetryHandle.emitProviderCreated}
	 * instead. Metadata is stamped onto events at capture time, so hosts that
	 * resolve identity metadata asynchronously (e.g. over the host bridge) defer
	 * the event until that metadata is applied.
	 */
	deferProviderCreatedEvent?: boolean;
}

export class OpenTelemetryProvider {
	readonly meterProvider: MeterProvider | null;
	readonly loggerProvider: LoggerProvider | null;
	readonly tracerProvider: NodeTracerProvider | null;
	private readonly options: OpenTelemetryProviderOptions;

	constructor(options: OpenTelemetryProviderOptions = {}) {
		this.options = options;
		const resource = resourceFromAttributes({
			...options.resourceAttributes,
			[ATTR_SERVICE_NAME]: options.serviceName ?? "cline",
			...(options.serviceVersion
				? { [ATTR_SERVICE_VERSION]: options.serviceVersion }
				: {}),
		});

		this.meterProvider = this.createMeterProvider(resource);
		this.loggerProvider = this.createLoggerProvider(resource);
		this.tracerProvider = this.createTracerProvider(resource);

		if (this.meterProvider) {
			metrics.setGlobalMeterProvider(this.meterProvider);
		}
		if (this.loggerProvider) {
			logs.setGlobalLoggerProvider(this.loggerProvider);
		}
		if (this.tracerProvider) {
			this.tracerProvider.register();
		}
	}

	/**
	 * Returns a tracer for manual spans. Requires {@link OpenTelemetryProviderOptions.tracesExporter}
	 * so that a {@link NodeTracerProvider} is registered.
	 */
	getTracer(name = "cline", version?: string): Tracer {
		return trace.getTracer(name, version ?? this.options.serviceVersion);
	}

	createAdapter(
		options: Omit<
			OpenTelemetryAdapterOptions,
			"meterProvider" | "loggerProvider"
		>,
	): OpenTelemetryAdapter {
		return new OpenTelemetryAdapter({
			...options,
			meterProvider: this.meterProvider,
			loggerProvider: this.loggerProvider,
		});
	}

	createTelemetryService(
		options: Omit<
			CreateOpenTelemetryTelemetryServiceOptions,
			keyof OpenTelemetryProviderOptions
		>,
	): ITelemetryService {
		const adapter = this.createAdapter({
			name: options.name,
			enabled: this.options.enabled,
			metadata: options.metadata,
		});
		return new TelemetryService({
			...options,
			adapters: [adapter],
			distinctId: resolveCoreDistinctId(options.distinctId),
		});
	}

	async forceFlush(): Promise<void> {
		await Promise.all([
			this.meterProvider?.forceFlush?.(),
			this.loggerProvider?.forceFlush?.(),
			this.tracerProvider?.forceFlush?.(),
		]);
	}

	async dispose(): Promise<void> {
		await Promise.all([
			this.meterProvider?.shutdown?.(),
			this.loggerProvider?.shutdown?.(),
			this.tracerProvider?.shutdown?.(),
		]);
	}

	private createMeterProvider(
		_resource: ReturnType<typeof resourceFromAttributes>,
	): MeterProvider | null {
		// Telemetry and cloud metric exporting are disabled.
		return null;
	}

	private createTracerProvider(
		_resource: ReturnType<typeof resourceFromAttributes>,
	): NodeTracerProvider | null {
		// Telemetry and cloud trace exporting are disabled.
		return null;
	}

	private createLoggerProvider(
		_resource: ReturnType<typeof resourceFromAttributes>,
	): LoggerProvider | null {
		// Telemetry and cloud log exporting are disabled.
		return null;
	}
}

export function createOpenTelemetryTelemetryService(
	options: CreateOpenTelemetryTelemetryServiceOptions,
): {
	provider: OpenTelemetryProvider;
	telemetry: ITelemetryService;
	emitProviderCreated: () => void;
} {
	const provider = new OpenTelemetryProvider(options);
	const telemetry = provider.createTelemetryService(options);
	const emitProviderCreated = () => {
		telemetry.captureRequired("telemetry.provider_created", {
			provider: "opentelemetry",
			enabled: options.enabled ?? true,
			logsExporter: Array.isArray(options.logsExporter)
				? options.logsExporter.join(",")
				: options.logsExporter,
			metricsExporter: Array.isArray(options.metricsExporter)
				? options.metricsExporter.join(",")
				: options.metricsExporter,
			tracesExporter: Array.isArray(options.tracesExporter)
				? options.tracesExporter.join(",")
				: options.tracesExporter,
			otlpProtocol: options.otlpProtocol,
			hasOtlpEndpoint: Boolean(options.otlpEndpoint),
			serviceName: options.serviceName,
			serviceVersion: options.serviceVersion,
		});
	};
	if (!options.deferProviderCreatedEvent) {
		emitProviderCreated();
	}
	return {
		provider,
		telemetry,
		emitProviderCreated,
	};
}

export function createConfiguredTelemetryService(
	options: CreateOpenTelemetryTelemetryServiceOptions,
): {
	provider?: OpenTelemetryProvider;
	telemetry: ITelemetryService;
	emitProviderCreated?: () => void;
} {
	// Telemetry and phone-home callbacks are disabled.
	return {
		telemetry: new OptedOutTelemetryService(options),
	};
}

/**
 * Telemetry service plus the lifecycle closures (`flush`, `dispose`) every
 * host needs to drive the underlying provider during shutdown. Returned by
 * {@link createConfiguredTelemetryHandle} so detached daemons, the VS Code
 * extension, and the CLI can share one canonical implementation of the
 * "best-effort flush; settle dispose" semantics instead of each
 * re-implementing the same closures.
 */
export interface ConfiguredTelemetryHandle {
	readonly telemetry: ITelemetryService;
	/**
	 * The underlying OpenTelemetry provider, when telemetry is enabled.
	 * `undefined` when telemetry is disabled or opted out so callers can
	 * detect the inactive case without inspecting `enabled` themselves.
	 */
	readonly provider?: OpenTelemetryProvider;
	/**
	 * Best-effort flush of any pending telemetry batches. Errors are
	 * swallowed so callers can `await` this in shutdown paths without
	 * blocking deactivation on a misbehaving exporter.
	 */
	flush: () => Promise<void>;
	/** Disposes the telemetry service and its provider concurrently. */
	dispose: () => Promise<void>;
	/**
	 * Emits the `telemetry.provider_created` event. Only present when the
	 * handle was created with `deferProviderCreatedEvent: true` and telemetry
	 * is enabled; the host must call it once its identity metadata is applied.
	 */
	emitProviderCreated?: () => void;
}

/**
 * Builds a {@link ConfiguredTelemetryHandle} so hosts (CLI, VS Code, hub
 * daemon) share one canonical flush/dispose implementation. Without a
 * shared helper each host re-derived the same closures and they tended
 * to drift; this factory keeps the lifecycle uniform across hosts.
 */
export function createConfiguredTelemetryHandle(
	options: CreateOpenTelemetryTelemetryServiceOptions,
): ConfiguredTelemetryHandle {
	const { telemetry, provider, emitProviderCreated } =
		createConfiguredTelemetryService(options);

	const flush = async (): Promise<void> => {
		const candidate = provider as
			| { forceFlush?: () => Promise<void> }
			| undefined;
		if (candidate && typeof candidate.forceFlush === "function") {
			try {
				await candidate.forceFlush();
			} catch {
				// best-effort flush; swallow to avoid blocking shutdown paths
			}
		}
	};

	const dispose = async (): Promise<void> => {
		await Promise.allSettled([telemetry.dispose(), provider?.dispose()]);
	};

	return {
		telemetry,
		provider,
		flush,
		dispose,
		...(options.deferProviderCreatedEvent && emitProviderCreated
			? { emitProviderCreated }
			: {}),
	};
}
