export interface GlobalModelCatalog {
  listGlobalModels(): Promise<Array<{ provider: string; models: string[] }>>;
}
