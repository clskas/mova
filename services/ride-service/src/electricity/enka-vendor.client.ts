import { Injectable } from '@nestjs/common';

/** Ce que la connexion Enka doit renvoyer pour une recharge réussie. */
export type VendResult = {
  /** Code de recharge à taper sur le compteur. */
  rechargeCode: string;
  /** Référence de la transaction chez Enka (rapprochement avec leur relevé). */
  providerReference?: string | null;
};

export type VendRequest = {
  orderId: string;
  meterNumber: string;
  amountCdf: number;
  phone: string;
};

/**
 * Connexion automatique au système revendeur Enka (mode « API »).
 *
 * Point de branchement : Enka n'a pas encore fourni sa documentation technique.
 * Tant que `isConnected()` renvoie false, le mode automatique ne fait rien et les
 * commandes restent traitées par les agents (portail revendeur ou guichet).
 * Une fois l'accord signé : implémenter `vend()` avec l'API Enka, lire l'adresse et
 * la clé dans des variables d'environnement (jamais dans le code ni dans les réglages
 * admin), puis faire renvoyer true à `isConnected()` quand elles sont présentes.
 */
@Injectable()
export class EnkaVendorClient {
  isConnected(): boolean {
    return false;
  }

  async vend(_request: VendRequest): Promise<VendResult> {
    throw new Error('Connexion Enka non branchée : la recharge passe par un agent.');
  }
}
