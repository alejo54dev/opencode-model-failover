/**
*	model-failover.ts
*
*	OpenCode plugin — fails over through a configured chain of models when a
*	session request keeps failing. It hooks the v2 retry decision: switch the
*	session to the next chain model and let the retry run, or stop with a
*	terminal notice once the chain is exhausted.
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
const PRE_WAIT_MS  = 1000 ;   // delay the retry after a successful switch
const MAX_SESSIONS = 64 ;     // per-session state kept before the oldest is dropped
const MAX_SWITCHES = 8 ;      // model switches per session before the chain is terminal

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

// SessionRetry input from the v2 retry hook (structural subset)
interface RetryInput
{
	sessionID : string ;
	agent : string ;
	model : ParsedModel ;
	error : { type : string; message : string; status? : number } ;
	attempt : number ;
	decision : { retry : false } | { retry : true; delay : number } ;
}

interface SessionEventData
{
	sessionID? : string ;
	model? : ParsedModel ;
}

// Per-session failover bookkeeping
interface SessionState
{
	original      : ParsedModel | null ;
	lastTarget    : string | null ;
	programmatic  : string | null ;
	switches      : number ;
	exhausted     : boolean ;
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

// ─── ModelFailover ──────────────────────────────────────────────────────────

class ModelFailover
{
	private config  : Config ;
	private client  : Context[ "session" ] ;
	private sessions : Map<string, SessionState> = new Map() ;

	constructor( config : Config, client : Context[ "session" ] )
	{
		this.config = config ;
		this.client = client ;
	}

	// ── Internal helpers ───────────────────────────────────────────────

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

	// Stable identity of a model reference
	protected key( model : ParsedModel | null ) : string
	{
		return model ? `${ model.providerID }/${ model.id }:${ model.variant ?? "" }` : "" ;
	}

	// Identity comparison between two model references
	protected sameModel( a : ParsedModel | null, b : ParsedModel | null ) : boolean
	{
		return !! a && !! b && a.providerID == b.providerID && a.id == b.id && a.variant == b.variant ;
	}

	// Get (or create) the state of a session, dropping the oldest when full
	protected stateFor( sessionID : string ) : SessionState
	{
		let state = this.sessions.get( sessionID ) ;

		if ( ! state )
		{
			state = { original : null, lastTarget : null, programmatic : null, switches : 0, exhausted : false } ;
			this.sessions.set( sessionID, state ) ;

			while ( this.sessions.size > MAX_SESSIONS )
			{
				const oldest = this.sessions.keys().next().value ;

				if ( oldest === undefined || oldest == sessionID ) break ;
				this.sessions.delete( oldest ) ;
			}
		}

		return state ;
	}

	// True when the error is worth a model switch (never for aborts)
	protected shouldFailover( error : RetryInput[ "error" ] ) : boolean
	{
		const message = ( error?.message ?? "" ).toLowerCase() ;
		const type    = ( error?.type ?? "" ).toLowerCase() ;

		if ( message == "aborted" || message.includes( "aborted" ) ) return false ;
		if ( type.includes( "abort" ) ) return false ;

		return true ;
	}

	// Next chain model after the failed one, skipping the model just tried
	protected nextTarget( state : SessionState, failed : ParsedModel ) : ParsedModel | null
	{
		const chain = this.config.chain ;
		const index = chain.findIndex( ( e ) =>
		{
			const model = this.parseEntry( e ) ;

			return !! model && this.sameModel( model, failed ) ;
		} ) ;

		const start = index >= 0 ? index + 1 : 0 ;

		for ( let i = start ; i < chain.length ; i ++ )
		{
			const model = this.parseEntry( chain[ i ] ) ;

			if ( ! model ) continue ;
			if ( this.sameModel( model, failed ) ) continue ;
			if ( state.lastTarget == this.key( model ) ) continue ;

			return model ;
		}

		return null ;
	}

	// Stop retrying and leave a visible terminal notice (once per session)
	protected async terminal( sessionID : string, state : SessionState, reason : string ) : Promise< void >
	{
		if ( state.exhausted ) return ;

		state.exhausted = true ;
		log( LOG_LEVEL.INFO, `Chain exhausted for ${ sessionID }: ${ reason }` ) ;

		await this.client.synthetic( {
			sessionID ,
			text : "❌ Failover chain exhausted." ,
			description : "model-failover" ,
			resume : false ,
		} ).catch( ( err ) =>
		{
			log( LOG_LEVEL.DEBUG, `Exhausted notice error for ${ sessionID }: ${ ( err as Error )?.message ?? "unknown" }` ) ;
		} ) ;
	}

	// ── Public hooks ──────────────────────────────────────────────────────

	// Retry hook: switch to the next chain model and let the retry run, or stop
	public async onRetry( input : RetryInput ) : Promise< void >
	{
		try
		{
			if ( ! this.config?.chain?.length ) return ;
			if ( ! input?.sessionID || ! input.model ) return ;
			if ( ! this.shouldFailover( input.error ) ) return ;

			const state = this.stateFor( input.sessionID ) ;

			if ( state.exhausted )
			{
				input.decision = { retry : false } ;
				return ;
			}

			const failed = input.model ;

			if ( state.switches >= MAX_SWITCHES )
			{
				input.decision = { retry : false } ;
				await this.terminal( input.sessionID, state, `${ state.switches } switches` ) ;
				return ;
			}

			let target = this.nextTarget( state, failed ) ;

			while ( target )
			{
				const label = `${ target.providerID }/${ target.id }${ target.variant ? ":" + target.variant : "" }` ;

				try
				{
					state.programmatic = this.key( target ) ;
					await this.client.switchModel( { sessionID : input.sessionID, model : target } ) ;

					state.lastTarget = this.key( target ) ;
					state.switches ++ ;
					input.decision = { retry : true, delay : PRE_WAIT_MS } ;

					log( LOG_LEVEL.INFO, `Failover ${ input.sessionID }: ${ this.key( failed ) } -> ${ label } (switch ${ state.switches })` ) ;
					return ;
				}
				catch ( err )
				{
					log( LOG_LEVEL.DEBUG, `Switch failed for ${ label }: ${ ( err as Error )?.message ?? String( err ) }` ) ;

					state.lastTarget = this.key( target ) ;
					target = this.nextTarget( state, failed ) ;
				}
			}

			input.decision = { retry : false } ;
			await this.terminal( input.sessionID, state, "no model left" ) ;
		}
		catch ( err )
		{
			log( LOG_LEVEL.ERROR, `retry hook: ${ ( err as Error )?.message ?? String( err ) }` ) ;
			input.decision = { retry : false } ;
		}
	}

	// Handle lifecycle events: manual model selection resets, deletion frees state
	public onEvent( event : { type : string; data? : SessionEventData } ) : void
	{
		const data = event.data ?? {} ;
		const sid  = data.sessionID ;

		if ( ! sid ) return ;

		if ( event.type == "session.deleted" )
		{
			this.sessions.delete( sid ) ;
			return ;
		}

		if ( event.type != "session.model.selected" ) return ;
		if ( ! data.model?.id ) return ;

		const state = this.stateFor( sid ) ;
		const key   = this.key( data.model ) ;

		// Ignore the selection emitted by our own switchModel call.
		if ( state.programmatic == key )
		{
			state.programmatic = null ;
			return ;
		}

		state.original     = { providerID : data.model.providerID, id : data.model.id, variant : data.model.variant } ;
		state.lastTarget   = null ;
		state.programmatic = null ;
		state.switches     = 0 ;
		state.exhausted    = false ;

		log( LOG_LEVEL.INFO, `Model selected: ${ key }` ) ;
	}

	// Dispose: clear all per-session state
	public dispose() : void
	{
		this.sessions.clear() ;
		log( LOG_LEVEL.INFO, "Disposed" ) ;
	}
}

// ─── Plugin ────────────────────────────────────────────────────────────────

// Plugin factory: load config, register the retry hook + lifecycle events
export default Plugin.define( {
	id : "model-failover" ,
	async setup( ctx : Context ) : Promise< () => Promise< void > >
	{
		const opts = loadConfig() ;

		if ( ! opts.enabled )
		{
			log( LOG_LEVEL.INFO, "Disabled" ) ;
			return async () => {} ;
		}

		const mf = new ModelFailover( opts, ctx.session ) ;
		const controller = new AbortController() ;
		const registration = await ctx.session.hook( "retry" , ( event ) => mf.onRetry( event as unknown as RetryInput ) ) ;

		void ( async () =>
		{
			try
			{
				for await ( const event of ctx.event.subscribe( {
					signal : controller.signal ,
					types : [ "session.deleted", "session.model.selected" ] ,
				} ) )
				{
					mf.onEvent( event as unknown as { type : string; data? : SessionEventData } ) ;
				}
			}
			catch ( err )
			{
				if ( controller.signal.aborted ) return ;

				log( LOG_LEVEL.ERROR, `event stream: ${ ( err as Error ).message }` ) ;
			}
		} )() ;

		return async () =>
		{
			controller.abort() ;
			await registration.dispose().catch( () => {} ) ;
			mf.dispose() ;
		} ;
	}
} ) ;

// ─── END ──────────────────────────────────────────────────────────────
