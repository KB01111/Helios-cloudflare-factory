import { forwardRef, type CSSProperties, type ComponentRef } from 'react';
import { Button, type ButtonProps, cn } from '@cloudflare/kumo';

export type OrangeButtonProps = Omit<ButtonProps, 'variant'>;

/**
 * Kumo primary-emphasis tokens, keyed off the Helios ember brand instead of the
 * UI kit's default accent. The gradient runs light-to-deep so the white label
 * always lands on a surface dark enough to stay legible.
 */
const orangeEmphasisStyle = {
	'--kumo-button-emphasis-ring':
		'color-mix(in oklch, var(--color-brand), black 16%)',
	'--kumo-button-emphasis-bg':
		'color-mix(in oklch, var(--color-brand), black 4%)',
	'--kumo-button-emphasis-gradient-start':
		'color-mix(in oklch, var(--color-brand), white 10%)',
	'--kumo-button-emphasis-gradient-end':
		'color-mix(in oklch, var(--color-brand), black 14%)',
} as CSSProperties;

export const OrangeButton = forwardRef<
	ComponentRef<typeof Button>,
	OrangeButtonProps
>(function OrangeButton({ className, style, ...props }, ref) {
	return (
		<Button
			ref={ref}
			{...(props as ButtonProps)}
			variant="primary"
			className={cn(className)}
			style={{ ...orangeEmphasisStyle, ...style }}
		/>
	);
});
