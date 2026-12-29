/** What differs between the bots on the web pages and in the connector's descriptions. */
export interface Brand {
  /** Where the posts come from. */
  site: string;
  /** Where people message the bot. */
  chatApp: string;
  botUrl: string;
  /** Already-escaped HTML. */
  home: string;
  privacy: string;
}
