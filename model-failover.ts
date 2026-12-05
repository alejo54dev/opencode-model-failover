/**
*	model-failover.ts
*
*	OpenCode plugin — Intercepts OpenCode model provider errors and fails
*	over through a configured chain of models.
*
*	Install: cp model-failover.ts ~/.config/opencode/plugins/model-failover.ts
*	Config:  ~/.config/opencode/model-failover.jsonc
*
*	Example config:
*	{
*		"enabled": true,
*		"chain":
*		[
*			{ "model": "opencode/hy3-free", "variant": "high" },
*			{ "model": "opencode/deepseek-v4-flash-free", "variant": "max" },
*			{ "model": "deepseek/deepseek-flash", "variant": "max" },
*			{ "model": "deepseek/deepseek-v4-pro", "variant": "high" },
*		],
*		"log_level": "info",    // "silent" | "error" | "info" | "debug"
*	}
*
*	@name model-failover
*	@version 1.1.27
*	@author Alejandro Carraretto
*	@assistant DeepSeek-V4
*	@license AGPL-3.0
*	@compatibility OpenCode v2
*/

import { Plugin, type Context } from "@opencode/plugin" ;
import { appendFileSync, readFileSync } from "node:fs" ;
import { homedir } from "node:os" ;
import { join } from "node:path" ;

// ─── Paths ─────────────────────────────────────────────────────────────────

const CONFIG_DIR  = join( homedir(), ".config", "opencode" ) ;
const CONFIG_FILE = join( CONFIG_DIR, "model-failover.jsonc" ) ;
const LOG_FILE    = join( CONFIG_DIR, "model-failover.log" ) ;

// ─── Constants ─────────────────────────────────────────────────────────────

const LOG_LEVEL =
{
	SILENT : 0,
	ERROR  : 1,
	INFO   : 2,
	DEBUG  : 3,
} as const ;

const CONFIG : Config =
{
	enabled   : true,
	chain     : [] as ChainEntry[],
	log_level : "info",
} ;

// Cascade guard — frozen values, not user knobs
const PRE_WAIT_MS      = 1000 ;          // delay before each chain attempt
const ATTEMPT_TIMEOUT  = 300_000 ;       // max wait for one forced prompt to settle

// ─── Interfaces ────────────────────────────────────────────────────────────

interface Config
{
	enabled   : boolean ;
	chain     : ChainEntry[] ;
	log_level : "silent" | "error" | "info" | "debug" ;
}

interface ChainEntry
{
	model : string ;
	variant? : string ;
}

interface ParsedModel
{
	providerID : string ;
	id         : string ;
	variant?   : string ;
}

interface SessionEventData
{
	sessionID? : string ;
	status? : { type : string } ;
	error? : { type? : string; message? : string; status? : number } ;
	model? : ParsedModel ;
}

// ─── Global Helpers ──────────────────────────────────────────────────────────

// Current local datetime as ISO-like string: "2026-07-06T20:30:26"
function timestamp() : string
{
	const utc    = new Date() ;
	const offset = utc.getTimezoneOffset() ;
	const local  = new Date( utc.getTime() - offset * 60 * 1000 ) ;

	return local.toISOString().slice( 0, 19 ) ;
}

// Load config from ~/.config/opencode/model-failover.jsonc, fall back to defaults
function loadConfig() : Config
{
	let file : Partial<Config> = {} ;
	let loaded = false ;

	try
	{
		file = Bun.JSONC.parse( readFileSync( CONFIG_FILE, "utf8" ) ) as Partial<Config> ;
		loaded = true ;
	}
	catch
	{
		log( LOG_LEVEL.ERROR, `Config not found or parse error at ${ CONFIG_FILE }` ) ;
	}

	Object.assign( CONFIG, file ) ;

	CONFIG.chain = Array.isArray( CONFIG.chain )
		? CONFIG.chain.filter( ( e : any ) => typeof e?.model == "string" && e.model != "" )
		: [] ;

	log( LOG_LEVEL.INFO, loaded ? "Config loaded" : "Config loaded (defaults)" ) ;
	log( LOG_LEVEL.INFO, `Loaded: ${ CONFIG.chain.length } models` ) ;

	return CONFIG ;
}

// Append timestamped entry to ~/.config/opencode/model-failover.log
function log( level : number, message : string ) : void
{
	const min = LOG_LEVEL[ ( CONFIG.log_level ?? "info" ).toUpperCase() ] ?? LOG_LEVEL.ERROR ;

	if ( level > min ) return ;

	const label = Object.keys( LOG_LEVEL )[ level ] ?? "" ;

	try
	{
		appendFileSync( LOG_FILE, `[${ timestamp() }] [${ label }]: ${ message }\n` ) ;
	}
	catch {}
}

// Resolve after ms milliseconds
function sleep( ms : number ) : Promise< void >
{
	return new Promise( resolve => setTimeout( resolve, ms ) ) ;
}

// ─── ModelFailover ──────────────────────────────────────────────────────────

class ModelFailover
{
	private config        : Config ;
	private client        : Context[ "session" ] ;
	private sessionID     : string | null   = null ;
	private originalModel : ParsedModel | null = null ;
	private failoverModel : ParsedModel | null = null ;
	private isBusy        : boolean = false ;

	// Initialize: store config + client, no side effects
	constructor( config : Config, client : Context[ "session" ] )
	{
		this.config = config ;
		this.client = client ;
	}

	// Parse a "provider/model" string into providerID + modelID + optional variant
	protected parseEntry( entry : ChainEntry ) : ParsedModel | null
	{
		const slash = entry.model.indexOf( "/" ) ;

		if ( slash == -1 ) return null ;

		return {
			providerID : entry.model.substring( 0, slash ) ,
			id         : entry.model.substring( slash + 1 ) ,
			variant    : entry.variant ,
		} ;
	}

	// Identity comparison between two model references
	protected sameModel( a : ParsedModel | null, b : ParsedModel | null ) : boolean
	{
		return !! a && !! b && a.providerID == b.providerID && a.id == b.id && a.variant == b.variant ;
	}

	// Last update timestamp of a session, used to tell a fresh run from a stale one
	protected async sessionUpdated( sessionID : string ) : Promise< number >
	{
		try
		{
			const session = await this.client.get( { sessionID } ) ;
			return ( session as { time? : { updated? : number } } )?.time?.updated ?? 0 ;
		}
		catch
		{
			return 0 ;
		}
	}

	// Poll until the session reports the wanted outcome after the given update time
	protected async waitForOutcome( sessionID : string, target : string, after : number ) : Promise< boolean >
	{
		const deadline = Date.now() + ATTEMPT_TIMEOUT ;

		await sleep( 1500 ) ;

		while ( Date.now() < deadline )
		{
			try
			{
				const session = await this.client.get( { sessionID } ) ;
				const outcome = ( session as { outcome? : string } )?.outcome ;
				const updated = ( session as { time? : { updated? : number } } )?.time?.updated ?? 0 ;

				if ( outcome == target && updated > after ) return true ;
			}
			catch {}

			await sleep( 2000 ) ;
		}

		return false ;
	}

	// Iterate the model chain, cancel the failed run, try each model in sequence until one settles OK
	protected async failover( sessionID : string ) : Promise< void >
	{
		if ( this.isBusy ) return ;
		if ( ! this.config?.chain?.length ) return ;
		if ( ! sessionID ) return ;

		this.isBusy = true ;

		try
		{
			const chain = this.config.chain ;

			for ( let i = 0 ; i < chain.length ; i ++ )
			{
				const entry = chain[ i ] ;
				const model = this.parseEntry( entry ) ;
				const label = `${ entry.model }${ entry.variant ? ":" + entry.variant : "" }` ;

				if ( ! model )
				{
					log( LOG_LEVEL.ERROR, `Bad model at [${ i }]: ${ entry.model }, skipping` ) ;
					continue ;
				}

				await sleep( PRE_WAIT_MS ) ;

				log( LOG_LEVEL.INFO, `Trying ${ i }: ${ label }` ) ;
				await this.client.interrupt( { sessionID, resume : false } ).catch( () => {} ) ;

				try
				{
					await this.client.switchModel( { sessionID, model } ) ;

					const before = await this.sessionUpdated( sessionID ) ;

					await this.client.prompt( {
						sessionID ,
						text : "Continue." ,
						metadata : { source : "model-failover", model : label } ,
					} ) ;

					if ( await this.waitForOutcome( sessionID, "succeeded", before ) )
					{
						log( LOG_LEVEL.INFO, `Override: ${ label }` ) ;
						this.failoverModel = model ;
						return ;
					}

					const session = await this.client.get( { sessionID } ) ;
					const outcome = ( session as { outcome? : string } )?.outcome ;

					log( LOG_LEVEL.DEBUG, `Attempt for ${ label } ended with outcome=${ outcome ?? "unknown" }` ) ;
				}
				catch ( err )
				{
					log( LOG_LEVEL.DEBUG, `Prompt failed for ${ label }: ${ ( err as Error )?.message ?? String( err ) }` ) ;
				}
			}

			this.failoverModel = null ;
			log( LOG_LEVEL.INFO, "Chain models exhausted" ) ;

			await this.client.interrupt( { sessionID, resume : false } ).catch( () => {} ) ;
			await this.client.synthetic( {
				sessionID ,
				text : "❌ Failover chain exhausted." ,
				description : "model-failover" ,
			} ).catch( ( err ) =>
			{
				log( LOG_LEVEL.DEBUG, `Exhausted notice error for ${ sessionID }: ${ ( err as Error )?.message ?? "unknown" }` ) ;
			} ) ;
		}
		finally
		{
			this.isBusy = false ;
		}
	}

	// ── Public hooks ──────────────────────────────────────────────────────

	// Handle events: deleted → dispose, retry/failure → failover, model selected → track
	public async onEvent( event : { type : string; data? : SessionEventData } ) : Promise< void >
	{
		const data = event.data ?? {} ;

		if ( event.type == "session.deleted" )
		{
			this.dispose() ;
			return ;
		}

		if ( event.type == "session.model.selected" )
		{
			const sid = data.sessionID ;

			if ( ! sid || ! data.model?.id ) return ;
			if ( this.isBusy ) return ;

			this.sessionID = sid ;

			if ( this.failoverModel && this.sameModel( data.model, this.failoverModel ) ) return ;

			if ( ! this.sameModel( data.model, this.originalModel ) )
			{
				this.failoverModel = null ;
				this.originalModel = { providerID : data.model.providerID, id : data.model.id, variant : data.model.variant } ;

				log( LOG_LEVEL.INFO, `Model changed: ${ this.originalModel.providerID }/${ this.originalModel.id }` ) ;
			}

			return ;
		}

		if ( event.type == "session.retry.scheduled" || event.type == "session.status" )
		{
			const sid = data.sessionID ;
			const retrying = event.type == "session.retry.scheduled" || data.status?.type == "retry" ;

			if ( ! sid || ! retrying ) return ;
			if ( this.isBusy || this.failoverModel ) return ;

			this.sessionID = sid ;
			log( LOG_LEVEL.DEBUG, `Cascade retry ${ sid }` ) ;

			await this.failover( sid ) ;
			return ;
		}

		if ( event.type != "session.execution.failed" ) return ;

		const err = data.error ;
		if ( ( err?.message ?? "" ) == "Aborted" ) return ;
		if ( ( err?.type ?? "" ).toLowerCase().includes( "abort" ) ) return ;

		const sid = data.sessionID ;
		if ( ! sid ) return ;
		if ( this.isBusy ) return ;

		if ( this.failoverModel && sid == this.sessionID )
		{
			log( LOG_LEVEL.DEBUG, `Stale skip: ${ err?.status ?? "?" } (override active)` ) ;
			return ;
		}

		this.sessionID = sid ;

		log( LOG_LEVEL.ERROR,
			`Fail: ${ this.originalModel?.providerID ?? "?" }/${ this.originalModel?.id ?? "?" } — ${ err?.status ?? "?" }`,
		);

		await this.failover( sid ) ;
	}

	// Dispose: clear all session state: sessionID, original/failover model, busy flag
	public dispose() : void
	{
		this.sessionID     = null ;
		this.originalModel = null ;
		this.failoverModel = null ;
		this.isBusy        = false ;

		log( LOG_LEVEL.INFO, "Disposed" ) ;
	}
}

// ─── Plugin ────────────────────────────────────────────────────────────────

// Plugin factory: load config, build ModelFailover, register event subscription
export default Plugin.define( {
	id : "model-failover" ,
	async setup( ctx : Context ) : Promise< () => void >
	{
		const opts = loadConfig() ;

		if ( ! opts.enabled )
		{
			log( LOG_LEVEL.INFO, "Disabled" ) ;
			return () => {} ;
		}

		const mf = new ModelFailover( opts, ctx.session ) ;
		const controller = new AbortController() ;

		void ( async () =>
		{
			try
			{
				for await ( const event of ctx.event.subscribe( {
					signal : controller.signal ,
					types : [ "session.deleted", "session.retry.scheduled", "session.status", "session.execution.failed", "session.model.selected" ] ,
				} ) )
				{
					await mf.onEvent( event as unknown as { type : string; data? : SessionEventData } ) ;
				}
			}
			catch ( err )
			{
				if ( controller.signal.aborted ) return ;

				log( LOG_LEVEL.ERROR, `event stream: ${ ( err as Error ).message }` ) ;
			}
		} )() ;

		return () =>
		{
			controller.abort() ;
			mf.dispose() ;
		} ;
	}
} ) ;

// ─── END ──────────────────────────────────────────────────────────────
