import { ComposioAdapter } from './composio.adapter';
import { InstagramNativeAdapter } from './instagram.native';
import type {
  ChannelAdapter,
  NormalizedChannelType,
  NormalizedProviderType,
} from './types';
import { WebWidgetAdapter } from './webwidget.adapter';
import { WhatsAppNativeAdapter } from './whatsapp.native';

class AdapterRegistry {
  private readonly composioAdapter = new ComposioAdapter();
  private readonly webWidgetAdapter = new WebWidgetAdapter();
  private readonly whatsAppNativeAdapter = new WhatsAppNativeAdapter();
  private readonly instagramNativeAdapter = new InstagramNativeAdapter();

  public getComposioAdapter(): ComposioAdapter {
    return this.composioAdapter;
  }

  public getAdapter(
    channelType: NormalizedChannelType,
    provider: NormalizedProviderType,
  ): ChannelAdapter {
    if (provider === 'COMPOSIO') {
      return this.composioAdapter;
    }

    switch (channelType) {
      case 'WEB_WIDGET':
        return this.webWidgetAdapter;
      case 'WHATSAPP':
        return this.whatsAppNativeAdapter;
      case 'INSTAGRAM':
        return this.instagramNativeAdapter;
      case 'EMAIL':
      case 'CUSTOM':
      default:
        return this.composioAdapter;
    }
  }
}

export const adapterRegistry = new AdapterRegistry();
